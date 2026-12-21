use std::io::Write;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::time::timeout;

use super::{
    build_staged_media_destination, is_streaming_manifest_name, join_remote_child_path,
    parse_compact_utc_timestamp_ms, NetworkRemoteEntry, StoredNetworkSource,
    MAX_NETWORK_FILE_BYTES,
};

const FTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const FTP_IO_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_FTP_LINE_BYTES: usize = 16 * 1024;
const MAX_FTP_LISTING_BYTES: usize = 8 * 1024 * 1024;

struct FtpSession {
    reader: BufReader<tokio::net::tcp::OwnedReadHalf>,
    writer: tokio::net::tcp::OwnedWriteHalf,
    peer_ip: IpAddr,
}

#[derive(Debug)]
struct FtpReply {
    code: u16,
    message: String,
}

fn ensure_no_control_chars(label: &str, value: &str) -> Result<(), String> {
    if value
        .bytes()
        .any(|byte| byte == b'\r' || byte == b'\n' || byte == 0)
    {
        return Err(format!("FTP {label} contains invalid control characters"));
    }
    Ok(())
}

impl FtpSession {
    async fn connect(source: &StoredNetworkSource) -> Result<Self, String> {
        if source.use_tls {
            return Err("FTP uses plain TCP; select HTTPS or WebDAV for TLS connections".into());
        }
        ensure_no_control_chars("host", &source.host)?;
        ensure_no_control_chars("username", &source.username)?;
        ensure_no_control_chars("password", &source.password)?;

        let clean_host = source
            .host
            .trim()
            .trim_start_matches('[')
            .trim_end_matches(']');
        if clean_host.is_empty() {
            return Err("FTP host cannot be empty".into());
        }

        let stream = timeout(
            FTP_CONNECT_TIMEOUT,
            TcpStream::connect((clean_host, source.port)),
        )
        .await
        .map_err(|_| format!("FTP connection to {}:{} timed out", clean_host, source.port))?
        .map_err(|error| {
            format!(
                "FTP connection to {}:{} failed: {error}",
                clean_host, source.port
            )
        })?;
        let peer_ip = stream
            .peer_addr()
            .map_err(|error| format!("Read FTP peer address: {error}"))?
            .ip();
        let (read_half, write_half) = stream.into_split();
        let mut session = Self {
            reader: BufReader::new(read_half),
            writer: write_half,
            peer_ip,
        };

        let greeting = session.read_reply().await?;
        if greeting.code != 220 {
            return Err(format!(
                "FTP server rejected greeting ({}): {}",
                greeting.code, greeting.message
            ));
        }

        let user = if source.username.trim().is_empty() {
            "anonymous"
        } else {
            source.username.trim()
        };
        let user_reply = session.command(&format!("USER {user}")).await?;
        match user_reply.code {
            230 => {}
            331 => {
                let pass = if source.username.trim().is_empty() && source.password.is_empty() {
                    "anonymous@"
                } else {
                    source.password.as_str()
                };
                let pass_reply = session.command(&format!("PASS {pass}")).await?;
                if pass_reply.code != 230 && pass_reply.code != 202 {
                    return Err(format!(
                        "FTP authentication failed ({}): {}",
                        pass_reply.code, pass_reply.message
                    ));
                }
            }
            code => {
                return Err(format!(
                    "FTP login rejected ({code}): {}",
                    user_reply.message
                ));
            }
        }

        // Negotiate UTF-8 filenames when supported and enforce binary image mode.
        let _ = session.command("OPTS UTF8 ON").await;
        let type_reply = session.command("TYPE I").await?;
        if (type_reply.code / 100) != 2 {
            return Err(format!(
                "FTP binary mode rejected ({}): {}",
                type_reply.code, type_reply.message
            ));
        }

        Ok(session)
    }

    async fn read_bounded_line(&mut self) -> Result<String, String> {
        let mut line = Vec::new();
        let read_fut = async {
            loop {
                let available = self
                    .reader
                    .fill_buf()
                    .await
                    .map_err(|error| format!("Read FTP response: {error}"))?;
                if available.is_empty() {
                    return Err("FTP server closed control connection unexpectedly".to_owned());
                }
                if let Some(newline_pos) = available.iter().position(|&b| b == b'\n') {
                    let take_len = newline_pos + 1;
                    if line.len() + take_len > MAX_FTP_LINE_BYTES {
                        return Err("FTP response line exceeded size limit".to_owned());
                    }
                    line.extend_from_slice(&available[..take_len]);
                    self.reader.consume(take_len);
                    break;
                }
                if line.len() + available.len() > MAX_FTP_LINE_BYTES {
                    return Err("FTP response line exceeded size limit".to_owned());
                }
                let consumed = available.len();
                line.extend_from_slice(available);
                self.reader.consume(consumed);
            }
            while matches!(line.last(), Some(b'\r' | b'\n')) {
                line.pop();
            }
            Ok(String::from_utf8_lossy(&line).into_owned())
        };
        timeout(FTP_IO_TIMEOUT, read_fut)
            .await
            .map_err(|_| "FTP server response timed out".to_owned())?
    }

    async fn read_reply(&mut self) -> Result<FtpReply, String> {
        let first = self.read_bounded_line().await?;
        if first.len() < 3 {
            return Err(format!("Malformed FTP response: {first}"));
        }
        let code: u16 = first[..3]
            .parse()
            .map_err(|_| format!("Invalid FTP status code in response: {first}"))?;
        let sep = first.as_bytes().get(3).copied();
        if sep != Some(b'-') {
            let message = first.get(4..).unwrap_or("").trim().to_owned();
            return Ok(FtpReply { code, message });
        }

        let end_prefix = format!("{code} ");
        let mut lines = vec![first.get(4..).unwrap_or("").trim().to_owned()];
        for _ in 0..256 {
            let next = self.read_bounded_line().await?;
            if let Some(rest) = next.strip_prefix(&end_prefix) {
                if !rest.trim().is_empty() {
                    lines.push(rest.trim().to_owned());
                }
                return Ok(FtpReply {
                    code,
                    message: lines.join(" "),
                });
            }
            lines.push(next.trim().to_owned());
        }
        Err("FTP multi-line response exceeded line limit".into())
    }

    async fn send_line(&mut self, command: &str) -> Result<(), String> {
        ensure_no_control_chars("command", command)?;
        let payload = format!("{command}\r\n");
        timeout(FTP_IO_TIMEOUT, async {
            self.writer
                .write_all(payload.as_bytes())
                .await
                .map_err(|error| format!("Send FTP command: {error}"))?;
            self.writer
                .flush()
                .await
                .map_err(|error| format!("Flush FTP command: {error}"))
        })
        .await
        .map_err(|_| "Sending FTP command timed out".to_owned())?
    }

    async fn command(&mut self, command: &str) -> Result<FtpReply, String> {
        self.send_line(command).await?;
        self.read_reply().await
    }

    async fn open_passive_stream(&mut self) -> Result<TcpStream, String> {
        let epsv = self.command("EPSV").await?;
        if epsv.code == 229 {
            if let Some(port) = parse_epsv_port(&epsv.message) {
                let addr = SocketAddr::new(self.peer_ip, port);
                if let Ok(Ok(stream)) = timeout(FTP_CONNECT_TIMEOUT, TcpStream::connect(addr)).await
                {
                    return Ok(stream);
                }
            }
        }

        let pasv = self.command("PASV").await?;
        if pasv.code != 227 {
            return Err(format!(
                "FTP passive mode failed ({}): {}",
                pasv.code, pasv.message
            ));
        }
        let (advertised_ip, port) = parse_pasv_address(&pasv.message)
            .ok_or_else(|| format!("Cannot parse FTP PASV address: {}", pasv.message))?;

        let primary_ip = if advertised_ip.is_unspecified()
            || (advertised_ip.is_loopback() && !self.peer_ip.is_loopback())
        {
            self.peer_ip
        } else {
            advertised_ip
        };

        let primary = SocketAddr::new(primary_ip, port);
        match timeout(FTP_CONNECT_TIMEOUT, TcpStream::connect(primary)).await {
            Ok(Ok(stream)) => Ok(stream),
            _ if primary_ip != self.peer_ip => {
                let fallback = SocketAddr::new(self.peer_ip, port);
                timeout(FTP_CONNECT_TIMEOUT, TcpStream::connect(fallback))
                    .await
                    .map_err(|_| "FTP passive data connection timed out".to_owned())?
                    .map_err(|error| format!("FTP passive data connection failed: {error}"))
            }
            Err(_) => Err("FTP passive data connection timed out".into()),
            Ok(Err(error)) => Err(format!("FTP passive data connection failed: {error}")),
        }
    }

    async fn read_data_listing(&mut self, mut stream: TcpStream) -> Result<String, String> {
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 16 * 1024];
        loop {
            let read = timeout(FTP_IO_TIMEOUT, stream.read(&mut chunk))
                .await
                .map_err(|_| "FTP directory listing timed out".to_owned())?
                .map_err(|error| format!("Read FTP directory listing: {error}"))?;
            if read == 0 {
                break;
            }
            if buffer.len() + read > MAX_FTP_LISTING_BYTES {
                return Err("FTP directory listing exceeded 8 MiB safety limit".into());
            }
            buffer.extend_from_slice(&chunk[..read]);
        }
        Ok(String::from_utf8_lossy(&buffer).into_owned())
    }

    async fn quit(mut self) {
        let _ = self.command("QUIT").await;
    }
}

pub(crate) fn parse_epsv_port(message: &str) -> Option<u16> {
    let start = message.find('(')?;
    let end = message[start + 1..].find(')')? + start + 1;
    let inner = &message[start + 1..end];
    let delim = inner.chars().next()?;
    let parts: Vec<&str> = inner.split(delim).collect();
    // Standard RFC 2428 format: |||<port>| -> ["", "", "", "<port>", ""]
    if parts.len() < 5 {
        return None;
    }
    let port: u16 = parts[3].trim().parse().ok()?;
    (port > 0).then_some(port)
}

pub(crate) fn parse_pasv_address(message: &str) -> Option<(IpAddr, u16)> {
    let bytes = message.as_bytes();
    let mut best_group: Option<[u16; 6]> = None;
    let mut idx = 0;
    while idx < bytes.len() {
        if bytes[idx].is_ascii_digit() {
            let mut nums = [0u16; 6];
            let mut count = 0;
            let mut cur = idx;
            while cur < bytes.len() && count < 6 {
                let start = cur;
                while cur < bytes.len() && bytes[cur].is_ascii_digit() {
                    cur += 1;
                }
                if cur == start {
                    break;
                }
                let Ok(val) = message[start..cur].parse::<u16>() else {
                    break;
                };
                if val > 255 {
                    break;
                }
                nums[count] = val;
                count += 1;
                if count < 6 {
                    if cur >= bytes.len() || bytes[cur] != b',' {
                        break;
                    }
                    cur += 1;
                }
            }
            if count == 6 {
                best_group = Some(nums);
                idx = cur;
                continue;
            }
        }
        idx += 1;
    }
    let [h1, h2, h3, h4, p1, p2] = best_group?;
    let port = p1.checked_mul(256)?.checked_add(p2)?;
    if port == 0 {
        return None;
    }
    Some((IpAddr::from([h1 as u8, h2 as u8, h3 as u8, h4 as u8]), port))
}

pub(crate) fn parse_mlsd_listing(raw: &str, dir_path: &str) -> Vec<NetworkRemoteEntry> {
    let mut entries = Vec::new();
    for raw_line in raw.lines() {
        let line = raw_line.trim_end_matches(['\r', '\n']);
        if line.trim().is_empty() {
            continue;
        }
        let Some((facts_str, name_part)) = line.split_once(' ') else {
            continue;
        };
        let name = name_part.trim_matches('/');
        if name.is_empty()
            || name == "."
            || name == ".."
            || name.contains('/')
            || name.contains('\\')
        {
            continue;
        }

        let mut entry_type: Option<String> = None;
        let mut size: Option<u64> = None;
        let mut modified_ms: Option<i64> = None;
        for fact in facts_str.split(';') {
            if fact.is_empty() {
                continue;
            }
            if let Some((key, val)) = fact.split_once('=') {
                match key.trim().to_ascii_lowercase().as_str() {
                    "type" => entry_type = Some(val.trim().to_ascii_lowercase()),
                    "size" | "sizd" => size = val.trim().parse::<u64>().ok(),
                    "modify" => modified_ms = parse_compact_utc_timestamp_ms(val.trim()),
                    _ => {}
                }
            }
        }

        match entry_type.as_deref() {
            Some("cdir" | "pdir") => continue,
            Some("dir") => {
                entries.push(NetworkRemoteEntry {
                    name: name.to_owned(),
                    remote_path: join_remote_child_path(dir_path, name),
                    is_dir: true,
                    size: None,
                    modified_ms,
                });
            }
            _ => {
                if is_streaming_manifest_name(name) {
                    continue;
                }
                entries.push(NetworkRemoteEntry {
                    name: name.to_owned(),
                    remote_path: join_remote_child_path(dir_path, name),
                    is_dir: false,
                    size,
                    modified_ms,
                });
            }
        }
    }
    entries
}

pub(crate) fn parse_legacy_list_listing(raw: &str, dir_path: &str) -> Vec<NetworkRemoteEntry> {
    let mut entries = Vec::new();
    for raw_line in raw.lines() {
        let line = raw_line.trim_end_matches(['\r', '\n']).trim_start();
        if line.is_empty() || line.starts_with("total ") {
            continue;
        }
        if let Some(entry) =
            parse_dos_list_line(line, dir_path).or_else(|| parse_unix_list_line(line, dir_path))
        {
            if !entry.is_dir && is_streaming_manifest_name(&entry.name) {
                continue;
            }
            entries.push(entry);
        }
    }
    entries
}

fn parse_dos_list_line(line: &str, dir_path: &str) -> Option<NetworkRemoteEntry> {
    // Example:
    // 12-21-26  04:15PM       <DIR>          Footage 2026
    // 12-21-2026  16:15             10485760 clip 01.mp4
    let first_byte = *line.as_bytes().first()?;
    if !first_byte.is_ascii_digit() {
        return None;
    }
    let (date_tok, rest1) = split_first_token(line)?;
    if !(date_tok.contains('-') || date_tok.contains('/')) {
        return None;
    }
    let (_time_tok, rest2) = split_first_token(rest1)?;
    let (attr_or_size, rest3) = split_first_token(rest2)?;
    let name = rest3.trim();
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\\') {
        return None;
    }
    let is_dir = attr_or_size.eq_ignore_ascii_case("<DIR>");
    let size = if is_dir {
        None
    } else {
        Some(attr_or_size.parse::<u64>().ok()?)
    };
    Some(NetworkRemoteEntry {
        name: name.to_owned(),
        remote_path: join_remote_child_path(dir_path, name),
        is_dir,
        size,
        modified_ms: None,
    })
}

fn parse_unix_list_line(line: &str, dir_path: &str) -> Option<NetworkRemoteEntry> {
    // Example:
    // drwxr-xr-x   2 user group     4096 Dec 21 16:30 Action Cam
    // -rw-r--r--   1 user group 12345678 Dec 21  2026 DJI_0001.MP4
    let (perm_tok, mut cursor) = split_first_token(line)?;
    let kind_char = perm_tok.chars().next()?;
    if !matches!(kind_char, 'd' | '-' | 'l') || perm_tok.len() < 10 {
        return None;
    }
    let (_links, rest) = split_first_token(cursor)?;
    cursor = rest;
    let (_owner, rest) = split_first_token(cursor)?;
    cursor = rest;

    // Some FTP servers omit group column; check whether the next token is numeric size followed by month.
    let (tok_a, after_a) = split_first_token(cursor)?;
    let (tok_b, after_b) = split_first_token(after_a)?;
    let (size_tok, date_start) = if is_month_or_iso_date(tok_b) {
        (tok_a, after_a)
    } else {
        (tok_b, after_b)
    };
    let parsed_size = size_tok.parse::<u64>().ok()?;

    let (date1, after_d1) = split_first_token(date_start)?;
    let raw_name = if date1.len() == 10 && date1.as_bytes().get(4) == Some(&b'-') {
        // ISO style: YYYY-MM-DD HH:MM filename
        let (_time_tok, after_d2) = split_first_token(after_d1)?;
        after_d2
    } else {
        // Traditional style: Mon DD HH:MM|YYYY filename
        let (_day_tok, after_d2) = split_first_token(after_d1)?;
        let (_time_or_year, after_d3) = split_first_token(after_d2)?;
        after_d3
    };

    let clean_name = if kind_char == 'l' {
        raw_name
            .split_once(" -> ")
            .map(|(left, _)| left)
            .unwrap_or(raw_name)
            .trim()
    } else {
        raw_name.trim()
    };
    if clean_name.is_empty()
        || clean_name == "."
        || clean_name == ".."
        || clean_name.contains('/')
        || clean_name.contains('\\')
    {
        return None;
    }

    let is_dir = kind_char == 'd';
    Some(NetworkRemoteEntry {
        name: clean_name.to_owned(),
        remote_path: join_remote_child_path(dir_path, clean_name),
        is_dir,
        size: (!is_dir).then_some(parsed_size),
        modified_ms: None,
    })
}

fn is_month_or_iso_date(token: &str) -> bool {
    if token.len() == 10 && token.as_bytes().get(4) == Some(&b'-') {
        return true;
    }
    matches!(
        token.to_ascii_lowercase().as_str(),
        "jan"
            | "feb"
            | "mar"
            | "apr"
            | "may"
            | "jun"
            | "jul"
            | "aug"
            | "sep"
            | "oct"
            | "nov"
            | "dec"
    )
}

fn split_first_token(input: &str) -> Option<(&str, &str)> {
    let trimmed = input.trim_start_matches([' ', '\t']);
    if trimmed.is_empty() {
        return None;
    }
    let end = trimmed.find([' ', '\t']).unwrap_or(trimmed.len());
    let token = &trimmed[..end];
    let rest = trimmed[end..].trim_start_matches([' ', '\t']);
    Some((token, rest))
}

fn split_parent_and_leaf(remote_path: &str) -> (&str, &str) {
    let trimmed = remote_path.trim_end_matches('/');
    if trimmed.is_empty() || trimmed == "/" {
        return ("/", "");
    }
    match trimmed.rsplit_once('/') {
        Some(("", leaf)) => ("/", leaf),
        Some((parent, leaf)) => (parent, leaf),
        None => ("/", trimmed),
    }
}

pub async fn list_ftp_directory(
    source: &StoredNetworkSource,
    target_path: &str,
) -> Result<Vec<NetworkRemoteEntry>, String> {
    ensure_no_control_chars("path", target_path)?;
    let mut session = FtpSession::connect(source).await?;
    let cwd = session.command(&format!("CWD {target_path}")).await?;
    if (cwd.code / 100) != 2 {
        // Check if `target_path` points directly to a single static file.
        let (parent, leaf) = split_parent_and_leaf(target_path);
        if !leaf.is_empty() && !is_streaming_manifest_name(leaf) {
            let parent_cwd = session.command(&format!("CWD {parent}")).await?;
            if (parent_cwd.code / 100) == 2 {
                let size_reply = session.command(&format!("SIZE {leaf}")).await?;
                if size_reply.code == 213 {
                    let size = size_reply.message.trim().parse::<u64>().ok();
                    session.quit().await;
                    return Ok(vec![NetworkRemoteEntry {
                        name: leaf.to_owned(),
                        remote_path: join_remote_child_path(parent, leaf),
                        is_dir: false,
                        size,
                        modified_ms: None,
                    }]);
                }
            }
        }
        let code = cwd.code;
        let msg = cwd.message;
        session.quit().await;
        return Err(format!(
            "FTP directory \"{target_path}\" unavailable ({code}): {msg}"
        ));
    }

    // Try RFC 3659 MLSD first; fall back to LIST when unsupported.
    let mlsd_stream = session.open_passive_stream().await?;
    session.send_line("MLSD").await?;
    let mlsd_start = session.read_reply().await?;
    if mlsd_start.code == 125 || mlsd_start.code == 150 {
        let listing = session.read_data_listing(mlsd_stream).await?;
        let end_reply = session.read_reply().await?;
        session.quit().await;
        if (end_reply.code / 100) != 2 {
            return Err(format!(
                "FTP MLSD completion failed ({}): {}",
                end_reply.code, end_reply.message
            ));
        }
        return Ok(parse_mlsd_listing(&listing, target_path));
    }
    drop(mlsd_stream);

    let list_stream = session.open_passive_stream().await?;
    session.send_line("LIST").await?;
    let list_start = session.read_reply().await?;
    if list_start.code != 125 && list_start.code != 150 {
        let code = list_start.code;
        let msg = list_start.message;
        session.quit().await;
        return Err(format!("FTP LIST rejected ({code}): {msg}"));
    }
    let listing = session.read_data_listing(list_stream).await?;
    let end_reply = session.read_reply().await?;
    session.quit().await;
    if (end_reply.code / 100) != 2 {
        return Err(format!(
            "FTP LIST completion failed ({}): {}",
            end_reply.code, end_reply.message
        ));
    }
    Ok(parse_legacy_list_listing(&listing, target_path))
}

pub async fn download_ftp_file(
    source: &StoredNetworkSource,
    remote_path: &str,
    dest_dir: &Path,
) -> Result<PathBuf, String> {
    ensure_no_control_chars("path", remote_path)?;
    let (parent, leaf) = split_parent_and_leaf(remote_path);
    if leaf.is_empty() {
        return Err("FTP file path is missing a file name".into());
    }
    if is_streaming_manifest_name(leaf) {
        return Err("Streaming playlists/manifests are not supported".into());
    }

    let mut session = FtpSession::connect(source).await?;
    let cwd = session.command(&format!("CWD {parent}")).await?;
    if (cwd.code / 100) != 2 {
        let code = cwd.code;
        let msg = cwd.message;
        session.quit().await;
        return Err(format!(
            "FTP parent folder \"{parent}\" unavailable ({code}): {msg}"
        ));
    }

    if let Ok(size_reply) = session.command(&format!("SIZE {leaf}")).await {
        if size_reply.code == 213 {
            if let Ok(declared) = size_reply.message.trim().parse::<u64>() {
                if declared > MAX_NETWORK_FILE_BYTES {
                    session.quit().await;
                    return Err(format!(
                        "Remote FTP file exceeds maximum supported size ({declared} bytes)"
                    ));
                }
            }
        }
    }

    let mut data_stream = session.open_passive_stream().await?;
    session.send_line(&format!("RETR {leaf}")).await?;
    let start_reply = session.read_reply().await?;
    if start_reply.code != 125 && start_reply.code != 150 {
        let code = start_reply.code;
        let msg = start_reply.message;
        session.quit().await;
        return Err(format!("FTP file transfer rejected ({code}): {msg}"));
    }

    std::fs::create_dir_all(dest_dir)
        .map_err(|error| format!("Create media directory: {error}"))?;
    let (final_path, part_path) = build_staged_media_destination(dest_dir, leaf);

    let transfer_result: Result<(), String> = async {
        let file = std::fs::File::create(&part_path)
            .map_err(|error| format!("Create staging file: {error}"))?;
        let mut writer = std::io::BufWriter::with_capacity(256 * 1024, file);
        let mut chunk = vec![0u8; 64 * 1024];
        let mut total_bytes = 0u64;
        loop {
            let read = timeout(FTP_IO_TIMEOUT, data_stream.read(&mut chunk))
                .await
                .map_err(|_| "FTP download timed out while reading data".to_owned())?
                .map_err(|error| format!("Read FTP file stream: {error}"))?;
            if read == 0 {
                break;
            }
            total_bytes = total_bytes
                .checked_add(read as u64)
                .ok_or_else(|| "FTP download byte counter overflow".to_owned())?;
            if total_bytes > MAX_NETWORK_FILE_BYTES {
                return Err("Remote FTP file exceeded maximum supported download size".into());
            }
            writer
                .write_all(&chunk[..read])
                .map_err(|error| format!("Write downloaded FTP chunk: {error}"))?;
        }
        writer
            .flush()
            .map_err(|error| format!("Flush downloaded FTP file: {error}"))?;
        let inner = writer
            .into_inner()
            .map_err(|error| format!("Finalize downloaded FTP file: {error}"))?;
        inner
            .sync_all()
            .map_err(|error| format!("Sync downloaded FTP file: {error}"))?;
        Ok(())
    }
    .await;

    drop(data_stream);

    if let Err(error) = transfer_result {
        let _ = std::fs::remove_file(&part_path);
        session.quit().await;
        return Err(error);
    }

    let complete_reply = session.read_reply().await;
    session.quit().await;
    match complete_reply {
        Ok(reply) if (reply.code / 100) == 2 => {}
        Ok(reply) => {
            let _ = std::fs::remove_file(&part_path);
            return Err(format!(
                "FTP transfer did not complete cleanly ({}): {}",
                reply.code, reply.message
            ));
        }
        Err(error) => {
            let _ = std::fs::remove_file(&part_path);
            return Err(error);
        }
    }

    std::fs::rename(&part_path, &final_path).map_err(|error| {
        let _ = std::fs::remove_file(&part_path);
        format!("Commit downloaded FTP file: {error}")
    })?;

    Ok(final_path)
}
