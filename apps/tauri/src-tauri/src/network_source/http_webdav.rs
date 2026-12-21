use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use quick_xml::events::Event;
use quick_xml::reader::Reader;
use serde::Deserialize;
use tauri_plugin_http::reqwest::{self, header, Client, Method, RequestBuilder, Url};

use super::{
    build_staged_media_destination, is_streaming_content_type, is_streaming_manifest_name,
    join_remote_child_path, normalize_remote_path, percent_decode_utf8, NetworkRemoteEntry,
    StoredNetworkSource, MAX_NETWORK_FILE_BYTES,
};

const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const HTTP_READ_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_HTML_INDEX_BYTES: usize = 4 * 1024 * 1024;
const MAX_WEBDAV_XML_BYTES: usize = 8 * 1024 * 1024;

const WEBDAV_PROPFIND_BODY: &str = r#"<?xml version="1.0" encoding="utf-8" ?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:displayname/>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getlastmodified/>
    <d:getcontenttype/>
  </d:prop>
</d:propfind>"#;

fn build_http_client() -> Result<Client, String> {
    Client::builder()
        .user_agent("RimeCut/0.1")
        .connect_timeout(HTTP_CONNECT_TIMEOUT)
        .read_timeout(HTTP_READ_TIMEOUT)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            let scheme = attempt.url().scheme();
            let allowed_scheme = scheme == "http" || scheme == "https";
            let downgraded =
                attempt.previous().iter().any(|u| u.scheme() == "https") && scheme != "https";
            if !allowed_scheme || downgraded || attempt.previous().len() >= 5 {
                attempt.error("Disallowed or excessive HTTP redirect")
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|error| format!("Create network HTTP client: {error}"))
}

fn build_remote_url(
    source: &StoredNetworkSource,
    remote_path: &str,
    trailing_slash: bool,
) -> Result<Url, String> {
    let scheme = if source.use_tls { "https" } else { "http" };
    let clean_host = source
        .host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']');
    if clean_host.is_empty() {
        return Err("Host cannot be empty".into());
    }
    let formatted_host = if clean_host.contains(':') {
        format!("[{clean_host}]")
    } else {
        clean_host.to_owned()
    };
    let mut url = Url::parse(&format!("{scheme}://{formatted_host}:{}/", source.port))
        .map_err(|error| format!("Invalid network endpoint URL: {error}"))?;

    let normalized = normalize_remote_path(remote_path)?;
    {
        let mut segments = url
            .path_segments_mut()
            .map_err(|_| "Endpoint URL cannot accept path segments".to_owned())?;
        segments.clear();
        for seg in normalized.split('/').filter(|seg| !seg.is_empty()) {
            segments.push(seg);
        }
        if trailing_slash && normalized != "/" {
            segments.push("");
        }
    }
    Ok(url)
}

fn apply_basic_auth(builder: RequestBuilder, source: &StoredNetworkSource) -> RequestBuilder {
    if source.username.trim().is_empty() && source.password.is_empty() {
        builder
    } else {
        let pass = (!source.password.is_empty()).then_some(source.password.as_str());
        builder.basic_auth(source.username.trim(), pass)
    }
}

async fn read_bounded_body(
    mut response: reqwest::Response,
    max_bytes: usize,
    label: &str,
) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("Read {label}: {error}"))?
    {
        if out.len() + chunk.len() > max_bytes {
            return Err(format!("{label} exceeded size limit"));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

pub async fn list_http_directory(
    source: &StoredNetworkSource,
    target_path: &str,
) -> Result<Vec<NetworkRemoteEntry>, String> {
    let normalized = normalize_remote_path(target_path)?;
    let looks_like_file = has_likely_file_extension(&normalized);
    let url = build_remote_url(source, &normalized, !looks_like_file)?;
    let client = build_http_client()?;

    let response = apply_basic_auth(client.get(url.clone()), source)
        .send()
        .await
        .map_err(|error| format!("HTTP request failed: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("HTTP server returned status {status}"));
    }

    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if is_streaming_content_type(&content_type) {
        return Err("Streaming media endpoints (HLS/DASH) are not supported".into());
    }

    let final_path_decoded = percent_decode_utf8(response.url().path());
    if content_type.starts_with("application/json") || content_type.contains("+json") {
        let bytes = read_bounded_body(response, MAX_HTML_INDEX_BYTES, "HTTP JSON listing").await?;
        return parse_http_json_index(&bytes, &normalized);
    }

    let is_html_or_text = content_type.is_empty()
        || content_type.starts_with("text/html")
        || content_type.starts_with("application/xhtml+xml")
        || content_type.starts_with("text/plain");
    if !is_html_or_text {
        // Direct single static media file URL: return metadata immediately without downloading bytes.
        let leaf = normalized
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .or_else(|| {
                final_path_decoded
                    .trim_end_matches('/')
                    .rsplit('/')
                    .next()
                    .filter(|s| !s.is_empty())
            })
            .ok_or_else(|| "Cannot determine remote file name from HTTP URL".to_owned())?;
        if is_streaming_manifest_name(leaf) {
            return Err("Streaming playlists/manifests are not supported".into());
        }
        let size = response.content_length();
        return Ok(vec![NetworkRemoteEntry {
            name: leaf.to_owned(),
            remote_path: normalized,
            is_dir: false,
            size,
            modified_ms: None,
        }]);
    }

    let final_url = response.url().clone();
    let bytes = read_bounded_body(response, MAX_HTML_INDEX_BYTES, "HTTP directory index").await?;
    let html = String::from_utf8_lossy(&bytes);
    Ok(parse_http_html_index(&html, &final_url, &normalized))
}

#[derive(Deserialize)]
struct JsonAutoindexEntry {
    name: String,
    #[serde(rename = "type", default)]
    entry_type: Option<String>,
    #[serde(default)]
    is_dir: Option<bool>,
    #[serde(default)]
    size: Option<u64>,
}

pub(crate) fn parse_http_json_index(
    bytes: &[u8],
    dir_path: &str,
) -> Result<Vec<NetworkRemoteEntry>, String> {
    let raw_entries: Vec<JsonAutoindexEntry> =
        serde_json::from_slice(bytes).map_err(|error| format!("Parse HTTP JSON index: {error}"))?;
    let mut out = Vec::new();
    for item in raw_entries {
        let clean = item.name.trim().trim_end_matches('/');
        if clean.is_empty()
            || clean == "."
            || clean == ".."
            || clean.contains('/')
            || clean.contains('\\')
        {
            continue;
        }
        let is_dir = item.is_dir.unwrap_or_else(|| {
            item.name.ends_with('/')
                || matches!(
                    item.entry_type.as_deref(),
                    Some("directory" | "dir" | "folder")
                )
        });
        if !is_dir && is_streaming_manifest_name(clean) {
            continue;
        }
        out.push(NetworkRemoteEntry {
            name: clean.to_owned(),
            remote_path: join_remote_child_path(dir_path, clean),
            is_dir,
            size: (!is_dir).then_some(item.size).flatten(),
            modified_ms: None,
        });
    }
    Ok(out)
}

pub(crate) fn parse_http_html_index(
    html: &str,
    page_url: &Url,
    logical_dir_path: &str,
) -> Vec<NetworkRemoteEntry> {
    let mut dir_url = page_url.clone();
    if !dir_url.path().ends_with('/') {
        let with_slash = format!("{}/", dir_url.path());
        dir_url.set_path(&with_slash);
    }
    let base_decoded_path = ensure_trailing_slash(&percent_decode_utf8(dir_url.path()));

    let mut seen = std::collections::HashSet::new();
    let mut entries = Vec::new();

    for raw_href in extract_html_anchor_hrefs(html) {
        let decoded_entities = decode_basic_html_entities(&raw_href);
        let href = decoded_entities.trim();
        if href.is_empty()
            || href.starts_with('#')
            || href.starts_with('?')
            || href.starts_with("javascript:")
            || href.starts_with("mailto:")
            || href.starts_with("data:")
        {
            continue;
        }
        let Ok(resolved) = dir_url.join(href) else {
            continue;
        };
        if resolved.scheme() != dir_url.scheme()
            || resolved.host_str() != dir_url.host_str()
            || resolved.port_or_known_default() != dir_url.port_or_known_default()
        {
            continue;
        }
        // Ignore pure query/sort links pointing to the exact same directory page.
        let resolved_decoded_path = percent_decode_utf8(resolved.path());
        if ensure_trailing_slash(&resolved_decoded_path) == base_decoded_path {
            continue;
        }
        let Some(relative) = resolved_decoded_path.strip_prefix(&base_decoded_path) else {
            continue;
        };
        if relative.is_empty() {
            continue;
        }
        let is_dir = relative.ends_with('/');
        let trimmed = relative.trim_end_matches('/');
        if trimmed.is_empty()
            || trimmed == "."
            || trimmed == ".."
            || trimmed.contains('/')
            || trimmed.contains('\\')
        {
            continue;
        }
        if !is_dir && is_streaming_manifest_name(trimmed) {
            continue;
        }
        let remote_path = join_remote_child_path(logical_dir_path, trimmed);
        if seen.insert(remote_path.clone()) {
            entries.push(NetworkRemoteEntry {
                name: trimmed.to_owned(),
                remote_path,
                is_dir,
                size: None,
                modified_ms: None,
            });
        }
    }
    entries
}

fn extract_html_anchor_hrefs(html: &str) -> Vec<String> {
    let mut hrefs = Vec::new();
    let bytes = html.as_bytes();
    let mut i = 0;
    while i + 2 < bytes.len() {
        if bytes[i] == b'<'
            && bytes[i + 1].eq_ignore_ascii_case(&b'a')
            && bytes[i + 2].is_ascii_whitespace()
        {
            let tag_start = i + 3;
            let mut cursor = tag_start;
            let mut in_quote: Option<u8> = None;
            while cursor < bytes.len() {
                let b = bytes[cursor];
                if let Some(q) = in_quote {
                    if b == q {
                        in_quote = None;
                    }
                } else if b == b'"' || b == b'\'' {
                    in_quote = Some(b);
                } else if b == b'>' {
                    break;
                }
                cursor += 1;
            }
            let attr_slice = &html[tag_start..cursor];
            if let Some(href) = extract_href_attribute(attr_slice) {
                hrefs.push(href);
            }
            i = cursor + 1;
            continue;
        }
        i += 1;
    }
    hrefs
}

fn extract_href_attribute(attrs: &str) -> Option<String> {
    let bytes = attrs.as_bytes();
    let mut i = 0;
    while i + 4 <= bytes.len() {
        let prev_ok = i == 0
            || bytes[i - 1].is_ascii_whitespace()
            || bytes[i - 1] == b'"'
            || bytes[i - 1] == b'\'';
        if prev_ok && attrs[i..].len() >= 4 && attrs[i..i + 4].eq_ignore_ascii_case("href") {
            let mut cur = i + 4;
            while cur < bytes.len() && bytes[cur].is_ascii_whitespace() {
                cur += 1;
            }
            if cur < bytes.len() && bytes[cur] == b'=' {
                cur += 1;
                while cur < bytes.len() && bytes[cur].is_ascii_whitespace() {
                    cur += 1;
                }
                if cur >= bytes.len() {
                    return None;
                }
                let quote = bytes[cur];
                if quote == b'"' || quote == b'\'' {
                    cur += 1;
                    let start = cur;
                    while cur < bytes.len() && bytes[cur] != quote {
                        cur += 1;
                    }
                    return Some(attrs[start..cur].to_owned());
                }
                let start = cur;
                while cur < bytes.len() && !bytes[cur].is_ascii_whitespace() && bytes[cur] != b'>' {
                    cur += 1;
                }
                return Some(attrs[start..cur].to_owned());
            }
        }
        i += 1;
    }
    None
}

fn decode_basic_html_entities(value: &str) -> String {
    value
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}

pub async fn list_webdav_directory(
    source: &StoredNetworkSource,
    target_path: &str,
) -> Result<Vec<NetworkRemoteEntry>, String> {
    let normalized = normalize_remote_path(target_path)?;
    let client = build_http_client()?;
    let method =
        Method::from_bytes(b"PROPFIND").map_err(|error| format!("PROPFIND method: {error}"))?;

    let primary_url =
        build_remote_url(source, &normalized, !has_likely_file_extension(&normalized))?;
    let mut response = send_propfind(&client, &method, primary_url, source).await?;
    if (response.status() == reqwest::StatusCode::NOT_FOUND
        || response.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED)
        && !has_likely_file_extension(&normalized)
    {
        let fallback_url = build_remote_url(source, &normalized, false)?;
        response = send_propfind(&client, &method, fallback_url, source).await?;
    }

    let status = response.status();
    if !status.is_success() && status.as_u16() != 207 {
        return Err(format!("WebDAV PROPFIND failed with status {status}"));
    }

    let request_url_path = percent_decode_utf8(response.url().path());
    let xml_bytes =
        read_bounded_body(response, MAX_WEBDAV_XML_BYTES, "WebDAV PROPFIND XML").await?;
    parse_webdav_multistatus(&xml_bytes, &request_url_path, &normalized)
}

async fn send_propfind(
    client: &Client,
    method: &Method,
    url: Url,
    source: &StoredNetworkSource,
) -> Result<reqwest::Response, String> {
    apply_basic_auth(
        client
            .request(method.clone(), url)
            .header("Depth", "1")
            .header(header::CONTENT_TYPE, "application/xml; charset=\"utf-8\"")
            .body(WEBDAV_PROPFIND_BODY),
        source,
    )
    .send()
    .await
    .map_err(|error| format!("WebDAV PROPFIND request failed: {error}"))
}

#[derive(Default)]
struct DavPropStat {
    status: String,
    is_collection: bool,
    display_name: Option<String>,
    content_length: Option<u64>,
    content_type: Option<String>,
}

#[derive(Default)]
struct DavResponseItem {
    href: String,
    propstats: Vec<DavPropStat>,
}

pub(crate) fn parse_webdav_multistatus(
    xml: &[u8],
    requested_url_path: &str,
    logical_dir_path: &str,
) -> Result<Vec<NetworkRemoteEntry>, String> {
    let mut reader = Reader::from_reader(xml);
    let mut buf = Vec::new();

    let mut responses: Vec<DavResponseItem> = Vec::new();
    let mut current_response: Option<DavResponseItem> = None;
    let mut current_propstat: Option<DavPropStat> = None;
    let mut in_resourcetype = false;
    let mut active_text_tag: Option<String> = None;
    let mut active_text_buf = String::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let name_bytes = e.name();
                let local = xml_local_name(name_bytes.as_ref());
                match local.as_str() {
                    "response" => {
                        current_response = Some(DavResponseItem::default());
                    }
                    "propstat" if current_response.is_some() => {
                        current_propstat = Some(DavPropStat::default());
                    }
                    "resourcetype" if current_propstat.is_some() => {
                        in_resourcetype = true;
                    }
                    "collection" if in_resourcetype => {
                        if let Some(propstat) = current_propstat.as_mut() {
                            propstat.is_collection = true;
                        }
                    }
                    "href" | "status" | "displayname" | "getcontentlength" | "getcontenttype" => {
                        active_text_tag = Some(local);
                        active_text_buf.clear();
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let name_bytes = e.name();
                let local = xml_local_name(name_bytes.as_ref());
                if local == "collection" && in_resourcetype {
                    if let Some(propstat) = current_propstat.as_mut() {
                        propstat.is_collection = true;
                    }
                }
            }
            Ok(Event::Text(ref e)) => {
                if active_text_tag.is_some() {
                    active_text_buf.push_str(&String::from_utf8_lossy(e.as_ref()));
                }
            }
            Ok(Event::CData(ref e)) => {
                if active_text_tag.is_some() {
                    active_text_buf.push_str(&String::from_utf8_lossy(e.as_ref()));
                }
            }
            Ok(Event::GeneralRef(ref e)) => {
                if active_text_tag.is_some() {
                    if let Ok(Some(ch)) = e.resolve_char_ref() {
                        active_text_buf.push(ch);
                    } else {
                        match String::from_utf8_lossy(e.as_ref()).as_ref() {
                            "amp" => active_text_buf.push('&'),
                            "lt" => active_text_buf.push('<'),
                            "gt" => active_text_buf.push('>'),
                            "quot" => active_text_buf.push('"'),
                            "apos" => active_text_buf.push('\''),
                            other => {
                                active_text_buf.push('&');
                                active_text_buf.push_str(other);
                                active_text_buf.push(';');
                            }
                        }
                    }
                }
            }
            Ok(Event::End(ref e)) => {
                let name_bytes = e.name();
                let local = xml_local_name(name_bytes.as_ref());
                if active_text_tag.as_deref() == Some(local.as_str()) {
                    assign_dav_text(
                        &local,
                        active_text_buf.trim(),
                        current_response.as_mut(),
                        current_propstat.as_mut(),
                    );
                    active_text_buf.clear();
                    active_text_tag = None;
                }
                match local.as_str() {
                    "resourcetype" => in_resourcetype = false,
                    "propstat" => {
                        if let (Some(resp), Some(ps)) =
                            (current_response.as_mut(), current_propstat.take())
                        {
                            resp.propstats.push(ps);
                        }
                    }
                    "response" => {
                        if let Some(resp) = current_response.take() {
                            responses.push(resp);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(error) => return Err(format!("Parse WebDAV XML response: {error}")),
            _ => {}
        }
        buf.clear();
    }

    let req_clean = trim_trailing_slash_preserve_root(requested_url_path);
    let req_dir_prefix = ensure_trailing_slash(&req_clean);

    let mut entries = Vec::new();
    let mut self_file_entry: Option<NetworkRemoteEntry> = None;

    for item in responses {
        if item.href.is_empty() {
            continue;
        }
        let href_path = extract_href_path(&item.href);
        let decoded_href = percent_decode_utf8(&href_path);
        let clean_href = trim_trailing_slash_preserve_root(&decoded_href);

        let selected_prop = item
            .propstats
            .iter()
            .find(|ps| ps.status.contains(" 200 ") || ps.status.ends_with(" 200"))
            .or_else(|| item.propstats.first());
        let is_dir = selected_prop.is_some_and(|ps| ps.is_collection);
        let size = selected_prop.and_then(|ps| ps.content_length);
        let content_type = selected_prop
            .and_then(|ps| ps.content_type.as_deref())
            .unwrap_or("");

        if clean_href == req_clean {
            if !is_dir {
                let leaf = clean_href
                    .rsplit('/')
                    .next()
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        selected_prop
                            .and_then(|ps| ps.display_name.as_deref())
                            .filter(|s| !s.is_empty())
                    });
                if let Some(name) = leaf {
                    if !is_streaming_manifest_name(name) && !is_streaming_content_type(content_type)
                    {
                        self_file_entry = Some(NetworkRemoteEntry {
                            name: name.to_owned(),
                            remote_path: logical_dir_path.to_owned(),
                            is_dir: false,
                            size,
                            modified_ms: None,
                        });
                    }
                }
            }
            continue;
        }

        let Some(relative) = clean_href.strip_prefix(&req_dir_prefix) else {
            continue;
        };
        if relative.is_empty()
            || relative == "."
            || relative == ".."
            || relative.contains('/')
            || relative.contains('\\')
        {
            continue;
        }
        if !is_dir
            && (is_streaming_manifest_name(relative) || is_streaming_content_type(content_type))
        {
            continue;
        }
        entries.push(NetworkRemoteEntry {
            name: relative.to_owned(),
            remote_path: join_remote_child_path(logical_dir_path, relative),
            is_dir,
            size: (!is_dir).then_some(size).flatten(),
            modified_ms: None,
        });
    }

    if entries.is_empty() {
        if let Some(single) = self_file_entry {
            entries.push(single);
        }
    }
    Ok(entries)
}

fn assign_dav_text(
    tag: &str,
    text: &str,
    current_response: Option<&mut DavResponseItem>,
    current_propstat: Option<&mut DavPropStat>,
) {
    if text.is_empty() {
        return;
    }
    match tag {
        "href" => {
            if let Some(resp) = current_response {
                if resp.href.is_empty() {
                    resp.href = text.to_owned();
                }
            }
        }
        "status" => {
            if let Some(ps) = current_propstat {
                ps.status = text.to_owned();
            }
        }
        "displayname" => {
            if let Some(ps) = current_propstat {
                ps.display_name = Some(text.to_owned());
            }
        }
        "getcontentlength" => {
            if let Some(ps) = current_propstat {
                ps.content_length = text.parse::<u64>().ok();
            }
        }
        "getcontenttype" => {
            if let Some(ps) = current_propstat {
                ps.content_type = Some(text.to_ascii_lowercase());
            }
        }
        _ => {}
    }
}

fn xml_local_name(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(raw);
    text.rsplit(':')
        .next()
        .unwrap_or(&text)
        .to_ascii_lowercase()
}

fn extract_href_path(href: &str) -> String {
    if href.starts_with("http://") || href.starts_with("https://") {
        if let Ok(parsed) = Url::parse(href) {
            return parsed.path().to_owned();
        }
    }
    href.split(['?', '#']).next().unwrap_or(href).to_owned()
}

fn trim_trailing_slash_preserve_root(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".to_owned()
    } else if trimmed.starts_with('/') {
        trimmed.to_owned()
    } else {
        format!("/{trimmed}")
    }
}

fn ensure_trailing_slash(path: &str) -> String {
    if path.ends_with('/') {
        path.to_owned()
    } else {
        format!("{path}/")
    }
}

fn has_likely_file_extension(path: &str) -> bool {
    if path.ends_with('/') {
        return false;
    }
    let leaf = path.rsplit('/').next().unwrap_or("");
    matches!(leaf.rsplit_once('.'), Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() && ext.len() <= 8)
}

pub async fn download_http_or_webdav_file(
    source: &StoredNetworkSource,
    remote_path: &str,
    dest_dir: &Path,
) -> Result<PathBuf, String> {
    let normalized = normalize_remote_path(remote_path)?;
    let leaf = normalized
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Remote file path is missing a file name".to_owned())?;
    if is_streaming_manifest_name(leaf) {
        return Err("Streaming playlists/manifests are not supported".into());
    }

    let url = build_remote_url(source, &normalized, false)?;
    let client = build_http_client()?;
    let mut response = apply_basic_auth(client.get(url), source)
        .send()
        .await
        .map_err(|error| format!("Network file download request failed: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "Network server rejected download with status {status}"
        ));
    }

    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if is_streaming_content_type(&content_type) {
        return Err(
            "Streaming media responses (HLS/DASH/live event streams) are not supported".into(),
        );
    }
    if content_type.starts_with("text/html") || content_type.starts_with("application/xhtml+xml") {
        return Err("Remote server returned an HTML page instead of a static media file".into());
    }
    if let Some(declared_len) = response.content_length() {
        if declared_len > MAX_NETWORK_FILE_BYTES {
            return Err(format!(
                "Remote file exceeds maximum supported size ({declared_len} bytes)"
            ));
        }
    }

    std::fs::create_dir_all(dest_dir)
        .map_err(|error| format!("Create media directory: {error}"))?;
    let (final_path, part_path) = build_staged_media_destination(dest_dir, leaf);

    let write_result: Result<(), String> = async {
        let file = std::fs::File::create(&part_path)
            .map_err(|error| format!("Create staging file: {error}"))?;
        let mut writer = std::io::BufWriter::with_capacity(256 * 1024, file);
        let mut total_bytes = 0u64;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| format!("Read network download stream: {error}"))?
        {
            total_bytes = total_bytes
                .checked_add(chunk.len() as u64)
                .ok_or_else(|| "Download byte counter overflow".to_owned())?;
            if total_bytes > MAX_NETWORK_FILE_BYTES {
                return Err("Remote file exceeded maximum supported download size".into());
            }
            writer
                .write_all(&chunk)
                .map_err(|error| format!("Write downloaded chunk: {error}"))?;
        }
        writer
            .flush()
            .map_err(|error| format!("Flush downloaded file: {error}"))?;
        let inner = writer
            .into_inner()
            .map_err(|error| format!("Finalize downloaded file: {error}"))?;
        inner
            .sync_all()
            .map_err(|error| format!("Sync downloaded file: {error}"))?;
        Ok(())
    }
    .await;

    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&part_path);
        return Err(error);
    }

    std::fs::rename(&part_path, &final_path).map_err(|error| {
        let _ = std::fs::remove_file(&part_path);
        format!("Commit downloaded file: {error}")
    })?;

    Ok(final_path)
}
