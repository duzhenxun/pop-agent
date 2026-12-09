//! `uint32` 小端长度前缀 + UTF-8 JSON 帧读写，与 `server/computer/framing.ts` 字节级一致。

use std::io::{self, Read, Write};

pub const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

/// 读取一帧 JSON；读到正常 EOF 时返回 `Ok(None)`。
pub fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<serde_json::Value>> {
    let mut header = [0u8; 4];
    match reader.read_exact(&mut header) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }

    let len = u32::from_le_bytes(header) as usize;
    if len == 0 || len > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("bad frame length: {len}"),
        ));
    }

    let mut body = vec![0u8; len];
    reader.read_exact(&mut body)?;
    let value = serde_json::from_slice(&body)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    Ok(Some(value))
}

/// 写入一帧 JSON 并立即 flush。
pub fn write_frame<W: Write>(writer: &mut W, value: &serde_json::Value) -> io::Result<()> {
    let body = serde_json::to_vec(value)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidInput, err))?;
    if body.is_empty() || body.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("frame size out of range: {}", body.len()),
        ));
    }
    let header = (body.len() as u32).to_le_bytes();
    writer.write_all(&header)?;
    writer.write_all(&body)?;
    writer.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Cursor;

    #[test]
    fn roundtrips_length_prefixed_json_frames() {
        let mut buf = Vec::new();
        let msg1 = json!({"jsonrpc": "2.0", "id": 1, "method": "hello"});
        let msg2 = json!({"jsonrpc": "2.0", "id": 2, "result": {"ok": true}});
        write_frame(&mut buf, &msg1).unwrap();
        write_frame(&mut buf, &msg2).unwrap();

        let mut cursor = Cursor::new(buf);
        assert_eq!(read_frame(&mut cursor).unwrap(), Some(msg1));
        assert_eq!(read_frame(&mut cursor).unwrap(), Some(msg2));
        assert_eq!(read_frame(&mut cursor).unwrap(), None);
    }

    #[test]
    fn rejects_zero_or_oversized_frame_header() {
        let mut zero = Cursor::new(0u32.to_le_bytes().to_vec());
        assert!(read_frame(&mut zero).is_err());

        let oversized = ((MAX_FRAME_BYTES as u32) + 1).to_le_bytes().to_vec();
        let mut big = Cursor::new(oversized);
        assert!(read_frame(&mut big).is_err());
    }
}
