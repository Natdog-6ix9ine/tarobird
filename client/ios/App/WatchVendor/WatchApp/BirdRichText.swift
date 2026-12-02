import SwiftUI
import TaroBirdWatchCore

/// Native blocks retain semantic type sizes; no horizontal desktop table or web view.
struct BirdRichText: View {
    let source: String
    let onPhone: () -> Void
    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(WatchRichText.parse(source).enumerated()), id: \.offset) { _, block in
                content(block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .environment(\.openURL, OpenURLAction { _ in onPhone(); return .handled })
    }

    @ViewBuilder private func content(_ block: WatchTextBlock) -> some View {
        switch block {
        case .paragraph(let text):
            inline(text)
                .fixedSize(horizontal: false, vertical: true)
        case .heading(let level, let text):
            inline(text)
                .font(level <= 2 ? .headline : .body.weight(.semibold))
                .foregroundStyle(BirdTheme.accent)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 2)
                .accessibilityAddTraits(.isHeader)
        case .list(let marker, let depth, let text):
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                listMarker(marker)
                inline(text)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, CGFloat(depth * 10))
        case .quote(let text):
            HStack(alignment: .top, spacing: 8) {
                RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                    .fill(BirdTheme.mark)
                    .frame(width: 2.5)
                inline(text)
                    .foregroundStyle(BirdTheme.softBody)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 2)
            .fixedSize(horizontal: false, vertical: true)
        case .code(let language, let text):
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(language.isEmpty ? L("代码", "Code") : language.uppercased())
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(BirdTheme.mark)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(L("自动换行", "Wrapped"))
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.muted)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                Rectangle()
                    .fill(BirdTheme.hairline)
                    .frame(height: 0.5)
                Text(text)
                    .font(.footnote.monospaced())
                    .foregroundStyle(BirdTheme.accent)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)
            }
            .background(BirdTheme.canvasCard, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(contrast == .increased ? BirdTheme.muted : BirdTheme.hairline, lineWidth: 1)
            }
        case .table(let headers, let rows):
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 5) {
                    Image(systemName: "tablecells")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(BirdTheme.mark)
                        .accessibilityHidden(true)
                    Text(L("表格 · \(rows.count) 条记录", "Table · \(rows.count) records"))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(BirdTheme.mark)
                }
                if rows.isEmpty {
                    Text(L("暂无记录", "No records"))
                        .font(.footnote)
                        .foregroundStyle(BirdTheme.muted)
                }
                ForEach(Array(rows.enumerated()), id: \.offset) { offset, row in
                    let columnCount = max(headers.count, row.count)
                    VStack(alignment: .leading, spacing: 0) {
                        HStack {
                            Text(L("记录 \(offset + 1)", "Record \(offset + 1)"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(BirdTheme.mark)
                            Spacer(minLength: 4)
                            Text("\(offset + 1) / \(rows.count)")
                                .font(.caption2)
                                .monospacedDigit()
                                .foregroundStyle(BirdTheme.muted)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)

                        Rectangle()
                            .fill(BirdTheme.hairline)
                            .frame(height: 0.5)

                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(0..<columnCount, id: \.self) { column in
                                let label = column < headers.count && !headers[column].isEmpty
                                    ? headers[column]
                                    : L("第 \(column + 1) 列", "Column \(column + 1)")
                                let rawValue = column < row.count ? row[column] : ""
                                let isEmptyValue = rawValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                tableField(
                                    label: label,
                                    value: isEmptyValue ? L("（空）", "(empty)") : rawValue,
                                    isEmptyValue: isEmptyValue
                                )
                                .padding(.vertical, 7)
                                if column + 1 < columnCount {
                                    Rectangle()
                                        .fill(Color.white.opacity(0.06))
                                        .frame(height: 0.5)
                                }
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 2)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(BirdTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .strokeBorder(contrast == .increased ? BirdTheme.muted : BirdTheme.hairline, lineWidth: 1)
                    }
                }
            }
        case .divider:
            Rectangle()
                .fill(BirdTheme.hairlineStrong)
                .frame(height: 1)
                .padding(.vertical, 2)
        }
    }

    @ViewBuilder private func listMarker(_ marker: String) -> some View {
        if marker == "☐" {
            Image(systemName: "square")
                .font(.caption)
                .foregroundStyle(BirdTheme.muted)
                .accessibilityLabel(L("未完成", "Unchecked"))
        } else if marker == "☑" {
            Image(systemName: "checkmark.square.fill")
                .font(.caption)
                .foregroundStyle(BirdTheme.green)
                .accessibilityLabel(L("已完成", "Checked"))
        } else {
            Text(marker)
                .font(.body)
                .foregroundStyle(BirdTheme.mark)
                .monospacedDigit()
        }
    }

    private func tableField(label: String, value: String, isEmptyValue: Bool) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                inline(label)
                    .font(.caption2)
                    .foregroundStyle(BirdTheme.muted)
                    .fixedSize()
                Spacer(minLength: 4)
                inline(value)
                    .font(.body)
                    .foregroundStyle(isEmptyValue ? BirdTheme.muted : BirdTheme.accent)
                    .fixedSize()
            }
            VStack(alignment: .leading, spacing: 3) {
                inline(label)
                    .font(.caption2)
                    .foregroundStyle(BirdTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
                inline(value)
                    .font(.body)
                    .foregroundStyle(isEmptyValue ? BirdTheme.muted : BirdTheme.accent)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .combine)
    }

    private func inline(_ value: String) -> Text {
        var attributed = (try? AttributedString(
            markdown: value,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        )) ?? AttributedString(value)

        // Make links and inline code visually distinct on monochrome OLED black.
        for run in attributed.runs {
            if run.link != nil {
                attributed[run.range].underlineStyle = .single
                attributed[run.range].foregroundColor = BirdTheme.control
            } else if run.inlinePresentationIntent?.contains(.code) == true {
                attributed[run.range].foregroundColor = BirdTheme.control
                attributed[run.range].backgroundColor = BirdTheme.elevated
            }
        }
        return Text(attributed)
    }
}
