#![cfg_attr(not(windows), allow(dead_code))]

//! PopAgent Windows 原生电脑控制驱动入口（`agent-computer.exe --stdio`）。
//!
//! 从 stdin 逐帧读取 `uint32 LE + UTF-8 JSON-RPC 2.0`，串行执行并写回 stdout；
//! 诊断日志一律写 stderr，绝不污染 stdout 二进制帧流。

mod coords;
mod error;
mod framing;
mod keys;
mod platform;
mod protocol;
mod settings;
mod snapshot_fmt;

use std::io::{self, BufReader, BufWriter};

use crate::framing::{read_frame, write_frame};
use crate::platform::NativeBackend;
use crate::protocol::Dispatcher;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("agent-computer-win {}", protocol::HELPER_VERSION);
        return;
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!(
            "agent-computer (Windows native helper, protocol {})\nUsage: agent-computer.exe --stdio",
            protocol::API_VERSION
        );
        return;
    }

    let mut dispatcher = Dispatcher::new(NativeBackend::default());
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = BufReader::new(stdin.lock());
    let mut writer = BufWriter::new(stdout.lock());

    loop {
        match read_frame(&mut reader) {
            Ok(Some(msg)) => {
                let reply = dispatcher.handle_message(msg);
                if let Err(err) = write_frame(&mut writer, &reply) {
                    eprintln!("[agent-computer-win] write frame failed: {err}");
                    break;
                }
            }
            Ok(None) => break,
            Err(err) => {
                eprintln!("[agent-computer-win] read frame error: {err}");
                break;
            }
        }
    }
}
