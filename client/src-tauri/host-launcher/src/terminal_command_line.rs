const QUOTE: u16 = b'"' as u16;
const BACKSLASH: u16 = b'\\' as u16;
const SPACE: u16 = b' ' as u16;
const TAB: u16 = b'\t' as u16;

pub fn build(args: impl IntoIterator<Item = Vec<u16>>) -> Vec<u16> {
    let mut line = Vec::new();
    for arg in args {
        if !line.is_empty() {
            line.push(SPACE);
        }
        if arg.is_empty() || arg.iter().any(|unit| matches!(*unit, SPACE | TAB | QUOTE)) {
            line.push(QUOTE);
            let mut slashes = 0;
            for unit in arg {
                if unit == QUOTE {
                    // Double the preceding backslashes, then escape the quote.
                    line.extend(std::iter::repeat_n(BACKSLASH, slashes + 1));
                }
                line.push(unit);
                slashes = if unit == BACKSLASH { slashes + 1 } else { 0 };
            }
            // Escape trailing backslashes before the closing delimiter.
            line.extend(std::iter::repeat_n(BACKSLASH, slashes));
            line.push(QUOTE);
        } else {
            line.extend(arg);
        }
    }
    line.push(0);
    line
}

#[cfg(test)]
mod tests {
    use super::build;

    #[test]
    fn preserves_surrogates_in_executable_and_arguments() {
        let executable = [b'C' as u16, b':' as u16, b'\\' as u16, b' ' as u16, 0xd800];
        // One valid non-BMP pair, a lone low surrogate and one literal U+FFFD.
        let argument = [0xd83d, 0xde80, 0xdc00, 0xfffd];
        let quote = u16::from(b'"');
        let space = u16::from(b' ');
        let expected = [
            &[quote],
            executable.as_slice(),
            &[quote, space],
            &argument,
            &[0],
        ]
        .concat();
        assert_eq!(build([executable.to_vec(), argument.to_vec()]), expected);
    }

    #[test]
    fn quotes_empty_whitespace_quotes_and_backslashes() {
        let args = [
            "cmd.exe",
            "",
            "two words\\",
            "a\\\"b",
            "tab\there",
            "no\\spaces",
        ];
        let expected = "cmd.exe \"\" \"two words\\\\\" \"a\\\\\\\"b\" \"tab\there\" no\\spaces";
        assert_eq!(
            build(args.map(|arg| arg.encode_utf16().collect())),
            expected.encode_utf16().chain([0]).collect::<Vec<_>>()
        );
    }
}
