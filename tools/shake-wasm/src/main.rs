use std::env;
use std::fs;
use std::io::Cursor;
use std::process;

use stellar_xdr::{Limited, Limits, ReadXdr, ScMetaEntry, ScSpecEntry, WriteXdr};
use wasmparser::{Parser, Payload, Validator};

const SPEC_SECTION_NAME: &str = "contractspecv0";
const META_SECTION_NAME: &str = "contractmetav0";

fn encode_uleb128(mut value: usize, out: &mut Vec<u8>) {
    loop {
        let mut byte = (value & 0x7f) as u8;
        value >>= 7;
        if value != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if value == 0 {
            break;
        }
    }
}

fn read_uleb128(bytes: &[u8], pos: &mut usize) -> Result<usize, String> {
    let mut result: usize = 0;
    let mut shift: u32 = 0;
    loop {
        if *pos >= bytes.len() {
            return Err("unexpected EOF while reading LEB128".to_string());
        }
        let byte = bytes[*pos];
        *pos += 1;
        let low = (byte & 0x7f) as usize;
        if shift >= usize::BITS || (low.checked_shl(shift).is_none()) {
            return Err("LEB128 overflow".to_string());
        }
        result |= low << shift;
        if (byte & 0x80) == 0 {
            return Ok(result);
        }
        shift += 7;
    }
}

fn read_meta_entries(wasm: &[u8]) -> Result<Vec<ScMetaEntry>, String> {
    for payload in Parser::new(0).parse_all(wasm) {
        let payload = payload.map_err(|e| format!("wasm parse error: {e}"))?;
        if let Payload::CustomSection(section) = payload {
            if section.name() == META_SECTION_NAME {
                let mut limited = Limited::new(Cursor::new(section.data()), Limits::none());
                return ScMetaEntry::read_xdr_iter(&mut limited)
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|e| format!("meta XDR parse error: {e}"));
            }
        }
    }
    Ok(Vec::new())
}

fn entry_label(entry: &ScSpecEntry) -> String {
    match entry {
        ScSpecEntry::FunctionV0(f) => format!("fn {}", f.name.to_utf8_string_lossy()),
        ScSpecEntry::UdtStructV0(s) => format!("struct {}", s.name.to_utf8_string_lossy()),
        ScSpecEntry::UdtUnionV0(u) => format!("union {}", u.name.to_utf8_string_lossy()),
        ScSpecEntry::UdtEnumV0(e) => format!("enum {}", e.name.to_utf8_string_lossy()),
        ScSpecEntry::UdtErrorEnumV0(e) => format!("error {}", e.name.to_utf8_string_lossy()),
        ScSpecEntry::EventV0(e) => format!("event {}", e.name.to_utf8_string_lossy()),
    }
}

fn replace_spec_section(wasm: &[u8], new_spec_bytes: &[u8]) -> Result<Vec<u8>, String> {
    if wasm.len() < 8 || &wasm[..8] != b"\0asm\x01\0\0\0" {
        return Err("invalid WASM magic/version header".to_string());
    }
    let mut out = Vec::with_capacity(wasm.len());
    out.extend_from_slice(&wasm[..8]);

    let mut pos = 8;
    let mut replaced = false;

    while pos < wasm.len() {
        let section_start = pos;
        let section_id = wasm[pos];
        pos += 1;
        let section_len = read_uleb128(wasm, &mut pos)?;
        let section_end = pos
            .checked_add(section_len)
            .ok_or_else(|| "section length overflow".to_string())?;
        if section_end > wasm.len() {
            return Err("section extends past EOF".to_string());
        }

        if section_id == 0 {
            let mut name_pos = pos;
            let name_len = read_uleb128(wasm, &mut name_pos)?;
            let name_end = name_pos
                .checked_add(name_len)
                .ok_or_else(|| "custom section name length overflow".to_string())?;
            if name_end > section_end {
                return Err("custom section name extends past section end".to_string());
            }
            if let Ok(name) = std::str::from_utf8(&wasm[name_pos..name_end]) {
                if name == SPEC_SECTION_NAME {
                    let name_bytes = SPEC_SECTION_NAME.as_bytes();
                    let mut payload = Vec::new();
                    encode_uleb128(name_bytes.len(), &mut payload);
                    payload.extend_from_slice(name_bytes);
                    payload.extend_from_slice(new_spec_bytes);

                    out.push(0x00);
                    encode_uleb128(payload.len(), &mut out);
                    out.extend_from_slice(&payload);
                    replaced = true;
                    pos = section_end;
                    continue;
                }
            }
        }

        out.extend_from_slice(&wasm[section_start..section_end]);
        pos = section_end;
    }

    if !replaced {
        return Err(format!("custom section `{SPEC_SECTION_NAME}` not found"));
    }
    Ok(out)
}

fn run() -> Result<(), String> {
    let args: Vec<String> = env::args().collect();
    if args.len() != 3 {
        return Err(format!("usage: {} <input.wasm> <output.wasm>", args[0]));
    }
    let input_path = &args[1];
    let output_path = &args[2];

    let wasm = fs::read(input_path).map_err(|e| format!("failed to read {input_path}: {e}"))?;
    let meta = read_meta_entries(&wasm)?;
    let entries = soroban_spec::read::from_wasm(&wasm)
        .map_err(|e| format!("failed to read spec from wasm: {e}"))?;
    let before_count = entries.len();
    let before_size = wasm.len();

    let markers = soroban_spec::shaking::find_all(&wasm);
    let model = soroban_spec::shaking::model_for_meta(&meta);
    let filtered: Vec<ScSpecEntry> =
        soroban_spec::shaking::filter(entries, &markers, model).collect();
    let reduced_entries: Vec<ScSpecEntry> = soroban_spec::reduce::reduce(&filtered)
        .map_err(|e| format!("spec reduce failed: {e}"))?
        .into_entries()
        .collect();

    let mut new_spec_bytes = Vec::new();
    for entry in &reduced_entries {
        let encoded = entry
            .to_xdr(Limits::none())
            .map_err(|e| format!("XDR encode failed: {e}"))?;
        new_spec_bytes.extend_from_slice(&encoded);
    }

    let out_wasm = replace_spec_section(&wasm, &new_spec_bytes)?;

    Validator::new()
        .validate_all(&out_wasm)
        .map_err(|e| format!("wasm validation failed: {e}"))?;
    let reparsed = soroban_spec::read::from_wasm(&out_wasm)
        .map_err(|e| format!("failed to re-parse spec from shaken wasm: {e}"))?;
    if reparsed.len() != reduced_entries.len() {
        return Err(format!(
            "re-parsed entry count mismatch: {} != {}",
            reparsed.len(),
            reduced_entries.len()
        ));
    }

    fs::write(output_path, &out_wasm).map_err(|e| format!("failed to write {output_path}: {e}"))?;

    println!("model: {model:?}");
    println!("markers found: {}", markers.len());
    println!("spec entries: {before_count} -> {} (filtered {})", reparsed.len(), filtered.len());
    println!("wasm size: {before_size} -> {} bytes", out_wasm.len());
    println!("kept entries:");
    for entry in &reparsed {
        println!("  - {}", entry_label(entry));
    }

    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!("shake-wasm error: {err}");
        process::exit(1);
    }
}
