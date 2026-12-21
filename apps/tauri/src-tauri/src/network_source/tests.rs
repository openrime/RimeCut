use std::net::IpAddr;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

use super::ftp::{
    parse_epsv_port, parse_legacy_list_listing, parse_mlsd_listing, parse_pasv_address,
};
use super::http_webdav::{parse_http_html_index, parse_http_json_index, parse_webdav_multistatus};
use super::{
    build_validated_source, download_remote_file_for_source, ensure_within_base_path,
    is_streaming_manifest_name, list_remote_directory_for_source, normalize_remote_path,
    read_stored_sources, write_stored_sources, NetworkProtocol, NetworkRemoteEntry,
    SaveNetworkSourceInput, StoredNetworkSource,
};

#[test]
fn normalizes_and_confines_remote_paths() {
    assert_eq!(normalize_remote_path("").unwrap(), "/");
    assert_eq!(
        normalize_remote_path("videos/2026/").unwrap(),
        "/videos/2026"
    );
    assert_eq!(
        normalize_remote_path(r"\nas\clips\a.mp4").unwrap(),
        "/nas/clips/a.mp4"
    );
    assert!(normalize_remote_path("/videos/../secret").is_err());
    assert!(normalize_remote_path("/videos/bad\r\nQUIT").is_err());

    assert_eq!(
        ensure_within_base_path("/videos", "/videos/day1/clip.mp4").unwrap(),
        "/videos/day1/clip.mp4"
    );
    assert!(ensure_within_base_path("/videos", "/videos_other/clip.mp4").is_err());
    assert!(ensure_within_base_path("/videos", "/other").is_err());
}

#[test]
fn persists_configs_without_exposing_passwords_in_summaries() {
    let dir = tempfile::tempdir().unwrap();
    let created = build_validated_source(
        SaveNetworkSourceInput {
            id: None,
            name: "Studio NAS".into(),
            protocol: NetworkProtocol::Webdav,
            host: "192.168.1.50".into(),
            port: Some(5005),
            use_tls: false,
            base_path: "/dav/media".into(),
            username: "editor".into(),
            password: Some("s3cr3t!".into()),
        },
        None,
    )
    .unwrap();
    assert!(created.to_summary().has_password);

    write_stored_sources(dir.path(), std::slice::from_ref(&created)).unwrap();
    let loaded = read_stored_sources(dir.path()).unwrap();
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].password, "s3cr3t!");

    // Updating without specifying `password` preserves the stored password.
    let updated = build_validated_source(
        SaveNetworkSourceInput {
            id: Some(created.id.clone()),
            name: "Studio NAS Renamed".into(),
            protocol: NetworkProtocol::Webdav,
            host: "192.168.1.50".into(),
            port: Some(5005),
            use_tls: false,
            base_path: "/dav/media".into(),
            username: "editor".into(),
            password: None,
        },
        Some(&loaded[0]),
    )
    .unwrap();
    assert_eq!(updated.password, "s3cr3t!");
    assert_eq!(updated.name, "Studio NAS Renamed");
}

#[test]
fn parses_ftp_epsv_pasv_mlsd_and_legacy_list_formats() {
    assert_eq!(
        parse_epsv_port("Entering Extended Passive Mode (|||49152|)"),
        Some(49152)
    );
    assert_eq!(
        parse_pasv_address("Entering Passive Mode (192,168,1,25,195,80)."),
        Some((IpAddr::from([192, 168, 1, 25]), 195 * 256 + 80))
    );

    let mlsd = "\
type=cdir;modify=20261221080000; .\r\n\
type=pdir;modify=20261221080000; ..\r\n\
type=dir;modify=20261221083000; Day 1\r\n\
type=file;size=4096;modify=20261221090000; DJI_0001.MP4\r\n\
type=file;size=512; live.m3u8\r\n";
    let parsed_mlsd = parse_mlsd_listing(mlsd, "/footage");
    assert_eq!(
        parsed_mlsd,
        vec![
            NetworkRemoteEntry {
                name: "Day 1".into(),
                remote_path: "/footage/Day 1".into(),
                is_dir: true,
                size: None,
                modified_ms: Some(1_797_841_800_000),
            },
            NetworkRemoteEntry {
                name: "DJI_0001.MP4".into(),
                remote_path: "/footage/DJI_0001.MP4".into(),
                is_dir: false,
                size: Some(4096),
                modified_ms: Some(1_797_843_600_000),
            },
        ]
    );

    let legacy = "\
total 24\r\n\
drwxr-xr-x   2 user group     4096 Dec 21 16:30 Action Cam\r\n\
-rw-r--r--   1 user group 12345678 Dec 21  2026 clip 01.mov\r\n\
-rw-r--r--   1 user group      400 Dec 21  2026 playlist.m3u8\r\n\
12-21-26  04:15PM       <DIR>          B-Roll\r\n\
12-21-2026  16:15              8192000 voiceover.wav\r\n";
    let parsed_legacy = parse_legacy_list_listing(legacy, "/media");
    assert_eq!(
        parsed_legacy,
        vec![
            NetworkRemoteEntry {
                name: "Action Cam".into(),
                remote_path: "/media/Action Cam".into(),
                is_dir: true,
                size: None,
                modified_ms: None,
            },
            NetworkRemoteEntry {
                name: "clip 01.mov".into(),
                remote_path: "/media/clip 01.mov".into(),
                is_dir: false,
                size: Some(12_345_678),
                modified_ms: None,
            },
            NetworkRemoteEntry {
                name: "B-Roll".into(),
                remote_path: "/media/B-Roll".into(),
                is_dir: true,
                size: None,
                modified_ms: None,
            },
            NetworkRemoteEntry {
                name: "voiceover.wav".into(),
                remote_path: "/media/voiceover.wav".into(),
                is_dir: false,
                size: Some(8_192_000),
                modified_ms: None,
            },
        ]
    );
}

#[test]
fn parses_http_html_json_and_webdav_multistatus_while_filtering_streams() {
    let page_url = tauri_plugin_http::reqwest::Url::parse("http://127.0.0.1:8080/videos/").unwrap();
    let html = r#"
        <html><body>
        <a href="?C=N;O=D">Name</a>
        <a href="../">Parent Directory</a>
        <a href="Raw%20Clips/">Raw Clips/</a>
        <a href="%E6%B5%8B%E8%AF%95.mp4">测试.mp4</a>
        <a href="stream.m3u8">stream.m3u8</a>
        <a href="https://other.example.com/evil.mp4">external</a>
        </body></html>
    "#;
    let html_entries = parse_http_html_index(html, &page_url, "/videos");
    assert_eq!(
        html_entries,
        vec![
            NetworkRemoteEntry {
                name: "Raw Clips".into(),
                remote_path: "/videos/Raw Clips".into(),
                is_dir: true,
                size: None,
                modified_ms: None,
            },
            NetworkRemoteEntry {
                name: "测试.mp4".into(),
                remote_path: "/videos/测试.mp4".into(),
                is_dir: false,
                size: None,
                modified_ms: None,
            },
        ]
    );

    let json = br#"[
        {"name":"Sub","type":"directory"},
        {"name":"intro.png","type":"file","size":2048},
        {"name":"dash.mpd","type":"file","size":500}
    ]"#;
    let json_entries = parse_http_json_index(json, "/assets").unwrap();
    assert_eq!(json_entries.len(), 2);
    assert!(json_entries[0].is_dir);
    assert_eq!(json_entries[1].name, "intro.png");
    assert_eq!(json_entries[1].size, Some(2048));

    let dav_xml = br#"<?xml version="1.0" encoding="utf-8"?>
    <D:multistatus xmlns:D="DAV:">
      <D:response>
        <D:href>/dav/projects/</D:href>
        <D:propstat>
          <D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>
          <D:status>HTTP/1.1 200 OK</D:status>
        </D:propstat>
      </D:response>
      <D:response>
        <D:href>/dav/projects/ Rush%2001 /</D:href>
        <D:propstat>
          <D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>
          <D:status>HTTP/1.1 200 OK</D:status>
        </D:propstat>
      </D:response>
      <D:response>
        <D:href>/dav/projects/shot_01.mp4</D:href>
        <D:propstat>
          <D:prop>
            <D:resourcetype/>
            <D:getcontentlength>987654</D:getcontentlength>
            <D:getcontenttype>video/mp4</D:getcontenttype>
          </D:prop>
          <D:status>HTTP/1.1 200 OK</D:status>
        </D:propstat>
      </D:response>
      <D:response>
        <D:href>/dav/projects/live.mpd</D:href>
        <D:propstat>
          <D:prop>
            <D:resourcetype/>
            <D:getcontenttype>application/dash+xml</D:getcontenttype>
          </D:prop>
          <D:status>HTTP/1.1 200 OK</D:status>
        </D:propstat>
      </D:response>
    </D:multistatus>"#;
    let dav_entries = parse_webdav_multistatus(dav_xml, "/dav/projects/", "/dav/projects").unwrap();
    assert_eq!(
        dav_entries,
        vec![
            NetworkRemoteEntry {
                name: " Rush 01 ".into(),
                remote_path: "/dav/projects/ Rush 01 ".into(),
                is_dir: true,
                size: None,
                modified_ms: None,
            },
            NetworkRemoteEntry {
                name: "shot_01.mp4".into(),
                remote_path: "/dav/projects/shot_01.mp4".into(),
                is_dir: false,
                size: Some(987_654),
                modified_ms: None,
            },
        ]
    );
    assert!(is_streaming_manifest_name("index.m3u8"));
}

#[tokio::test]
async fn lists_and_downloads_over_http_and_webdav_servers() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();

    let server_task = tokio::spawn(async move {
        for _ in 0..4 {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let mut raw = vec![0u8; 4096];
            let n = socket.read(&mut raw).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&raw[..n]);
            let first_line = req.lines().next().unwrap_or("");
            let has_auth = req.lines().any(|line| {
                line.to_ascii_lowercase()
                    .starts_with("authorization: basic ")
            });

            let response = if !has_auth {
                "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .as_bytes()
                    .to_vec()
            } else if first_line.starts_with("PROPFIND /dav/ ") {
                let body = r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/Camera/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/clip.mp4</d:href>
    <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>12</d:getcontentlength><d:getcontenttype>video/mp4</d:getcontenttype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
</d:multistatus>"#;
                format!(
                    "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .into_bytes()
            } else if first_line.starts_with("GET /http/ ") {
                let body = r#"<html><body><a href="../">..</a><a href="Sub/">Sub/</a><a href="audio.wav">audio.wav</a></body></html>"#;
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .into_bytes()
            } else if first_line.starts_with("GET /dav/clip.mp4 ") {
                let payload = b"MP4DATA_1234";
                let mut head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len()
                )
                .into_bytes();
                head.extend_from_slice(payload);
                head
            } else if first_line.starts_with("GET /dav/live.mp4 ") {
                b"HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: 7\r\nConnection: close\r\n\r\n#EXTM3U"
                    .to_vec()
            } else {
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
            };
            let _ = socket.write_all(&response).await;
            let _ = socket.shutdown().await;
        }
    });

    let dav_source = StoredNetworkSource {
        id: "dav-1".into(),
        name: "Test DAV".into(),
        protocol: NetworkProtocol::Webdav,
        host: "127.0.0.1".into(),
        port,
        use_tls: false,
        base_path: "/dav".into(),
        username: "alice".into(),
        password: "secret".into(),
    };
    let dav_list = list_remote_directory_for_source(&dav_source, None)
        .await
        .unwrap();
    assert_eq!(dav_list.len(), 2);
    assert_eq!(dav_list[0].name, "Camera");
    assert!(dav_list[0].is_dir);
    assert_eq!(dav_list[1].name, "clip.mp4");
    assert_eq!(dav_list[1].size, Some(12));

    let http_source = StoredNetworkSource {
        protocol: NetworkProtocol::Http,
        base_path: "/http".into(),
        ..dav_source.clone()
    };
    let http_list = list_remote_directory_for_source(&http_source, None)
        .await
        .unwrap();
    assert_eq!(http_list.len(), 2);
    assert_eq!(http_list[0].name, "Sub");
    assert_eq!(http_list[1].name, "audio.wav");

    let stage_dir = tempfile::tempdir().unwrap();
    let downloaded =
        download_remote_file_for_source(&dav_source, "/dav/clip.mp4", stage_dir.path())
            .await
            .unwrap();
    assert_eq!(std::fs::read(&downloaded).unwrap(), b"MP4DATA_1234");
    assert!(downloaded
        .file_name()
        .unwrap()
        .to_string_lossy()
        .ends_with("clip.mp4"));

    // Verify streaming MIME response is rejected even if extension looks like .mp4
    let stream_err =
        download_remote_file_for_source(&dav_source, "/dav/live.mp4", stage_dir.path())
            .await
            .unwrap_err();
    assert!(stream_err.contains("Streaming"));

    server_task.abort();
}

#[tokio::test]
async fn lists_and_downloads_over_ftp_passive_server() {
    let control_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = control_listener.local_addr().unwrap().port();

    let server_task = tokio::spawn(async move {
        for _ in 0..2 {
            let Ok((socket, _)) = control_listener.accept().await else {
                break;
            };
            let (read_half, mut writer) = socket.into_split();
            let mut lines = BufReader::new(read_half).lines();
            let _ = writer
                .write_all(b"220-Welcome to Test FTP\r\n220 Ready\r\n")
                .await;

            let mut data_listener: Option<TcpListener> = None;
            while let Ok(Some(line)) = lines.next_line().await {
                let cmd = line.trim();
                if cmd.starts_with("USER ") {
                    let _ = writer.write_all(b"331 User OK, need password\r\n").await;
                } else if cmd.starts_with("PASS ") {
                    let _ = writer.write_all(b"230 Logged in\r\n").await;
                } else if cmd == "OPTS UTF8 ON" {
                    let _ = writer.write_all(b"200 UTF8 enabled\r\n").await;
                } else if cmd == "TYPE I" {
                    let _ = writer.write_all(b"200 Binary mode\r\n").await;
                } else if cmd.starts_with("CWD ") {
                    let _ = writer.write_all(b"250 Directory changed\r\n").await;
                } else if cmd == "EPSV" {
                    let dl = TcpListener::bind("127.0.0.1:0").await.unwrap();
                    let dp = dl.local_addr().unwrap().port();
                    data_listener = Some(dl);
                    let reply = format!("229 Entering Extended Passive Mode (|||{dp}|)\r\n");
                    let _ = writer.write_all(reply.as_bytes()).await;
                } else if cmd == "MLSD" {
                    let dl = data_listener.take().unwrap();
                    let (mut data_sock, _) = dl.accept().await.unwrap();
                    let _ = writer.write_all(b"150 Opening data connection\r\n").await;
                    let listing = b"type=dir; Scenes\r\ntype=file;size=9; intro.mp4\r\ntype=file;size=100; live.m3u8\r\n";
                    let _ = data_sock.write_all(listing).await;
                    let _ = data_sock.shutdown().await;
                    drop(data_sock);
                    let _ = writer.write_all(b"226 Transfer complete\r\n").await;
                } else if cmd == "SIZE intro.mp4" {
                    let _ = writer.write_all(b"213 9\r\n").await;
                } else if cmd == "RETR intro.mp4" {
                    let dl = data_listener.take().unwrap();
                    let (mut data_sock, _) = dl.accept().await.unwrap();
                    let _ = writer
                        .write_all(b"150 Opening binary data connection\r\n")
                        .await;
                    let _ = data_sock.write_all(b"FTP_BYTES").await;
                    let _ = data_sock.shutdown().await;
                    drop(data_sock);
                    let _ = writer.write_all(b"226 Transfer complete\r\n").await;
                } else if cmd == "QUIT" {
                    let _ = writer.write_all(b"221 Bye\r\n").await;
                    break;
                } else {
                    let _ = writer.write_all(b"502 Command not implemented\r\n").await;
                }
            }
        }
    });

    let ftp_source = StoredNetworkSource {
        id: "ftp-1".into(),
        name: "Test FTP".into(),
        protocol: NetworkProtocol::Ftp,
        host: "127.0.0.1".into(),
        port,
        use_tls: false,
        base_path: "/".into(),
        username: "ftpuser".into(),
        password: "ftppass".into(),
    };

    let entries = list_remote_directory_for_source(&ftp_source, Some("/media"))
        .await
        .unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].name, "Scenes");
    assert!(entries[0].is_dir);
    assert_eq!(entries[1].name, "intro.mp4");
    assert_eq!(entries[1].size, Some(9));

    let stage_dir = tempfile::tempdir().unwrap();
    let downloaded =
        download_remote_file_for_source(&ftp_source, "/media/intro.mp4", stage_dir.path())
            .await
            .unwrap();
    assert_eq!(std::fs::read(&downloaded).unwrap(), b"FTP_BYTES");

    server_task.abort();
}
