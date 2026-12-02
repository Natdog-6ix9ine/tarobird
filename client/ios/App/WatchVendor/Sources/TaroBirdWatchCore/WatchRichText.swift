import Foundation

/// A bounded, read-only Markdown projection. Unknown syntax stays readable as text.
/// Tables preserve every cell; display labels for extra/missing columns belong to the UI.
public enum WatchTextBlock: Equatable, Sendable {
    case paragraph(String)
    case heading(Int, String)
    case list(marker: String, depth: Int, text: String)
    case quote(String)
    case code(language: String, text: String)
    case table(headers: [String], rows: [[String]])
    case divider
}

public enum WatchRichText {
    public static func parse(_ source: String) -> [WatchTextBlock] {
        let lines = String(source.prefix(1000)).replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var result: [WatchTextBlock] = [], paragraph: [String] = []
        var index = 0
        func flush() {
            if !paragraph.isEmpty { result.append(.paragraph(paragraph.joined(separator: "\n"))); paragraph = [] }
        }
        while index < lines.count {
            let line = lines[index], trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty { flush(); index += 1; continue }
            if let fence = fence(trimmed) {
                flush(); index += 1
                var code: [String] = []
                while index < lines.count {
                    let candidate = lines[index].trimmingCharacters(in: .whitespaces)
                    if candidate.allSatisfy({ $0 == fence.character }) && candidate.count >= fence.count {
                        index += 1; break
                    }
                    code.append(lines[index]); index += 1
                }
                result.append(.code(language: fence.language, text: code.joined(separator: "\n")))
                continue
            }
            if index + 1 < lines.count, let headers = cells(line), let separator = cells(lines[index + 1]),
               headers.count == separator.count, separator.allSatisfy(isSeparator) {
                flush(); index += 2
                var rows: [[String]] = []
                while index < lines.count, !lines[index].trimmingCharacters(in: .whitespaces).isEmpty,
                      let row = cells(lines[index]) { rows.append(row); index += 1 }
                result.append(.table(headers: headers, rows: rows)); continue
            }
            let hashes = trimmed.prefix(while: { $0 == "#" }).count
            if (1...6).contains(hashes), trimmed.dropFirst(hashes).first == " " {
                flush(); result.append(.heading(hashes, String(trimmed.dropFirst(hashes + 1)))); index += 1; continue
            }
            if trimmed.hasPrefix(">") {
                flush(); var quote: [String] = []
                while index < lines.count {
                    let next = lines[index].trimmingCharacters(in: .whitespaces)
                    guard next.hasPrefix(">") else { break }
                    quote.append(String(next.dropFirst()).trimmingCharacters(in: .whitespaces)); index += 1
                }
                result.append(.quote(quote.joined(separator: "\n"))); continue
            }
            let compact = trimmed.filter { !$0.isWhitespace }
            if compact.count >= 3, ["-", "*", "_"].contains(String(compact.first!)), Set(compact).count == 1 {
                flush(); result.append(.divider); index += 1; continue
            }
            if let item = listItem(line) {
                flush(); result.append(item); index += 1; continue
            }
            paragraph.append(line); index += 1
        }
        flush(); return result
    }

    private static func fence(_ line: String) -> (character: Character, count: Int, language: String)? {
        guard let character = line.first, character == "`" || character == "~" else { return nil }
        let count = line.prefix(while: { $0 == character }).count
        guard count >= 3 else { return nil }
        return (character, count, String(line.dropFirst(count)).trimmingCharacters(in: .whitespaces))
    }

    private static func listItem(_ line: String) -> WatchTextBlock? {
        let text = line.trimmingCharacters(in: .whitespaces)
        let depth = min(2, (line.count - text.count) / 2)
        var marker: String, body: String
        if ["- ", "* ", "+ "].contains(String(text.prefix(2))) {
            marker = "•"; body = String(text.dropFirst(2))
        } else {
            let digits = text.prefix(while: { $0.isNumber && $0.isASCII })
            let tail = text.dropFirst(digits.count)
            guard !digits.isEmpty, digits.count <= 9, tail.hasPrefix(". ") || tail.hasPrefix(") ") else { return nil }
            marker = String(digits) + "."; body = String(tail.dropFirst(2))
        }
        if body.hasPrefix("[ ] ") { marker = "☐"; body = String(body.dropFirst(4)) }
        else if body.hasPrefix("[x] ") || body.hasPrefix("[X] ") { marker = "☑"; body = String(body.dropFirst(4)) }
        return .list(marker: marker, depth: depth, text: body)
    }

    private static func isSeparator(_ cell: String) -> Bool {
        let content = cell.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
        return content.count >= 3 && content.allSatisfy { $0 == "-" }
    }

    /// Split only unescaped pipes outside a matched inline code span.
    private static func cells(_ line: String) -> [String]? {
        let chars = Array(line.trimmingCharacters(in: .whitespaces))
        var result: [String] = [], cell = "", index = 0, codeTicks = 0, delimiters: [Int] = []
        while index < chars.count {
            let char = chars[index]
            if char == "\\", index + 1 < chars.count {
                cell.append(char); cell.append(chars[index + 1]); index += 2; continue
            }
            if char == "`" {
                var end = index
                while end < chars.count && chars[end] == "`" { end += 1 }
                let count = end - index
                if codeTicks == count { codeTicks = 0 }
                else if codeTicks == 0 {
                    // An unmatched backtick must not swallow later column separators.
                    var scan = end
                    while scan < chars.count {
                        if chars[scan] != "`" { scan += 1; continue }
                        var last = scan
                        while last < chars.count && chars[last] == "`" { last += 1 }
                        if last - scan == count { codeTicks = count; break }
                        scan = last
                    }
                }
                cell += String(repeating: "`", count: count); index = end; continue
            }
            if char == "|", codeTicks == 0 {
                result.append(cell.trimmingCharacters(in: .whitespaces)); cell = ""; delimiters.append(index)
            } else { cell.append(char) }
            index += 1
        }
        guard !delimiters.isEmpty else { return nil }
        result.append(cell.trimmingCharacters(in: .whitespaces))
        if delimiters.first == 0 { result.removeFirst() }
        if delimiters.last == chars.count - 1 { result.removeLast() }
        return result.isEmpty ? nil : result
    }
}
