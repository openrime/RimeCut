/// Checks Spherical Video V2 metadata on the first video track of an MP4
/// movie box. The caller supplies the `moov` payload, without reading `mdat`.
pub fn is_equirectangular_mp4_movie(movie: &[u8]) -> bool {
    let video = boxes(movie)
        .filter(|(kind, _)| *kind == b"trak")
        .filter_map(|(_, track)| child(track, b"mdia"))
        .find(|media| {
            child(media, b"hdlr").is_some_and(|handler| handler.get(8..12) == Some(b"vide"))
        });

    let descriptions = video
        .and_then(|media| child(media, b"minf"))
        .and_then(|info| child(info, b"stbl"))
        .and_then(|table| child(table, b"stsd"))
        .and_then(|description| description.get(8..));

    descriptions
        .into_iter()
        .flat_map(boxes)
        .filter_map(|(_, entry)| entry.get(78..))
        .filter_map(|entry| child(entry, b"sv3d"))
        .filter_map(|spherical| child(spherical, b"proj"))
        .any(|projection| {
            child(projection, b"equi").is_some_and(|equi| equi.len() == 20 && equi[..4] == [0; 4])
        })
}

fn child<'a>(data: &'a [u8], kind: &[u8; 4]) -> Option<&'a [u8]> {
    boxes(data).find_map(|(tag, data)| (tag == kind).then_some(data))
}

fn boxes(mut data: &[u8]) -> impl Iterator<Item = (&[u8], &[u8])> {
    std::iter::from_fn(move || {
        let size = u32::from_be_bytes(data.get(..4)?.try_into().ok()?);
        let kind = data.get(4..8)?;
        let (size, header) = match size {
            0 => (data.len(), 8),
            1 => {
                let size = u64::from_be_bytes(data.get(8..16)?.try_into().ok()?);
                (usize::try_from(size).ok()?, 16)
            }
            size => (size as usize, 8),
        };
        let payload = data.get(header..size)?;
        data = &data[size..];
        Some((kind, payload))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mp4_box(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut data = ((8 + payload.len()) as u32).to_be_bytes().to_vec();
        data.extend_from_slice(kind);
        data.extend_from_slice(payload);
        data
    }

    fn track(projection: &[u8], role: &[u8; 4]) -> Vec<u8> {
        let entry = mp4_box(b"hvc1", &[&[0; 78], projection].concat());
        let description = mp4_box(
            b"stsd",
            &[&[0, 0, 0, 0, 0, 0, 0, 1], entry.as_slice()].concat(),
        );
        let info = mp4_box(b"minf", &mp4_box(b"stbl", &description));
        let handler = mp4_box(b"hdlr", &[&[0; 8], role.as_slice()].concat());
        mp4_box(b"trak", &mp4_box(b"mdia", &[handler, info].concat()))
    }

    #[test]
    fn accepts_erp_from_the_visual_sample_entry() {
        let projection = mp4_box(b"sv3d", &mp4_box(b"proj", &mp4_box(b"equi", &[0; 20])));
        assert!(is_equirectangular_mp4_movie(&track(&projection, b"vide")));
        assert!(!is_equirectangular_mp4_movie(&track(&projection, b"soun")));
        assert!(!is_equirectangular_mp4_movie(&track(
            &mp4_box(b"avcC", &projection),
            b"vide"
        )));
    }

    #[test]
    fn rejects_flat_other_projections_and_truncated_metadata() {
        assert!(!is_equirectangular_mp4_movie(&track(&[], b"vide")));
        let cubemap = mp4_box(b"sv3d", &mp4_box(b"proj", &mp4_box(b"cbmp", &[0; 12])));
        assert!(!is_equirectangular_mp4_movie(&track(&cubemap, b"vide")));
        let short = mp4_box(b"sv3d", &mp4_box(b"proj", &mp4_box(b"equi", &[0; 8])));
        let movie = track(&short, b"vide");
        assert!(!is_equirectangular_mp4_movie(&movie));
        assert!(!is_equirectangular_mp4_movie(&movie[..movie.len() - 1]));
    }
}
