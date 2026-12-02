import SwiftUI
import TaroBirdWatchCore

/// TaroBird's default monochrome palette, adapted to an OLED Watch canvas.
/// Source: client/src/palette-tokens.css and brand-theme.css (see docs/DESIGN.md).
enum BirdTheme {
    static let accent = Color(hex: 0xeeeeee)
    static let surface = Color(hex: 0x1c1c1c)
    static let canvasCard = Color(hex: 0x151515)
    static let elevated = Color(hex: 0x252525)
    static let muted = Color(hex: 0xaaaaaa)
    static let softBody = Color(hex: 0xc8c8c8)
    static let mark = Color(hex: 0xa39b91)
    static let control = Color(hex: 0xe7e2dc)
    static let controlInk = Color(hex: 0x514c45)
    static let ink = Color(hex: 0x171717)
    static let orange = Color(hex: 0xe6ad55)
    static let green = Color(hex: 0x5fc285)
    static let red = Color(hex: 0xf2737a)

    static let hairline = Color.white.opacity(0.09)
    static let hairlineStrong = Color.white.opacity(0.16)
    static let warmHairline = Color(hex: 0xa39b91).opacity(0.36)
    static let controlSoft = Color(hex: 0xe7e2dc).opacity(0.14)
    static let orangeSoft = Color(hex: 0xe6ad55).opacity(0.15)
    static let greenSoft = Color(hex: 0x5fc285).opacity(0.15)
    static let redSoft = Color(hex: 0xf2737a).opacity(0.15)
    static let markSoft = Color(hex: 0xa39b91).opacity(0.16)
}

private extension Color {
    init(hex: UInt32) {
        self.init(.sRGB, red: Double((hex >> 16) & 255) / 255,
                  green: Double((hex >> 8) & 255) / 255, blue: Double(hex & 255) / 255, opacity: 1)
    }
}

/// Primary, secondary and destructive action buttons. Tone-only press feedback; never scales or bounces.
struct BirdButtonStyle: ButtonStyle {
    var prominent = false
    var destructive = false
    var compact = false
    @Environment(\.isEnabled) private var enabled
    @Environment(\.colorSchemeContrast) private var contrast

    func makeBody(configuration: Configuration) -> some View {
        let radius: CGFloat = prominent ? 22 : 18
        let fill: Color = prominent ? BirdTheme.control : destructive ? BirdTheme.redSoft : BirdTheme.elevated
        let ink: Color = prominent ? BirdTheme.controlInk : destructive ? BirdTheme.red : BirdTheme.accent
        let stroke: Color = prominent
            ? .clear
            : destructive
                ? (contrast == .increased ? BirdTheme.red : BirdTheme.red.opacity(0.42))
                : (contrast == .increased ? BirdTheme.muted : BirdTheme.hairlineStrong)

        configuration.label
            .font((compact ? Font.footnote : Font.body).weight(.semibold))
            .multilineTextAlignment(.center)
            .padding(.horizontal, 12)
            .padding(.vertical, compact ? 8 : 10)
            .frame(maxWidth: .infinity, minHeight: prominent ? 46 : 44)
            .foregroundStyle(ink)
            .background(fill, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay {
                if stroke != .clear {
                    RoundedRectangle(cornerRadius: radius, style: .continuous)
                        .strokeBorder(stroke, lineWidth: 1)
                }
            }
            .opacity(!enabled ? 0.42 : configuration.isPressed ? 0.72 : 1)
    }
}

/// Interactive content cards (navigation rows, questions, attention items, review jump cards).
struct BirdCardButtonStyle: ButtonStyle {
    var accentBorder: Color? = nil
    var tintFill: Color? = nil
    @Environment(\.isEnabled) private var enabled
    @Environment(\.colorSchemeContrast) private var contrast

    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        let border = accentBorder ?? (contrast == .increased ? BirdTheme.muted : BirdTheme.hairline)
        configuration.label
            .multilineTextAlignment(.leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .foregroundStyle(BirdTheme.accent)
            .background {
                ZStack {
                    shape.fill(BirdTheme.surface)
                    if let tintFill { shape.fill(tintFill) }
                }
            }
            .overlay { shape.strokeBorder(border, lineWidth: accentBorder != nil ? 1.2 : 1) }
            .opacity(!enabled ? 0.45 : configuration.isPressed ? 0.72 : 1)
    }
}

/// Option cards for Ask User Question single-select and multi-select choices.
struct BirdOptionButtonStyle: ButtonStyle {
    var selected: Bool
    @Environment(\.isEnabled) private var enabled
    @Environment(\.colorSchemeContrast) private var contrast

    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        let border = selected
            ? BirdTheme.control
            : (contrast == .increased ? BirdTheme.muted : BirdTheme.hairline)
        configuration.label
            .multilineTextAlignment(.leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .foregroundStyle(BirdTheme.accent)
            .background {
                ZStack {
                    shape.fill(BirdTheme.surface)
                    if selected { shape.fill(BirdTheme.controlSoft) }
                }
            }
            .overlay { shape.strokeBorder(border, lineWidth: selected ? 1.5 : 1) }
            .opacity(!enabled ? 0.45 : configuration.isPressed ? 0.72 : 1)
    }
}

/// Non-interactive display surface, visually calmer than tappable buttons.
struct BirdSurfaceCard<Content: View>: View {
    var borderColor: Color? = nil
    var tintFill: Color? = nil
    var padding: CGFloat = 11
    @ViewBuilder let content: () -> Content
    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let stroke = borderColor ?? (contrast == .increased ? BirdTheme.muted.opacity(0.65) : BirdTheme.hairline)
        VStack(alignment: .leading, spacing: 6) {
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(padding)
        .background {
            ZStack {
                shape.fill(BirdTheme.canvasCard)
                if let tintFill { shape.fill(tintFill) }
            }
        }
        .overlay { shape.strokeBorder(stroke, lineWidth: 1) }
    }
}

struct BirdStatusPill: View {
    let text: String
    var symbol: String? = nil
    var dot = false
    let color: Color

    var body: some View {
        HStack(spacing: 5) {
            if dot {
                Circle().fill(color).frame(width: 6, height: 6).accessibilityHidden(true)
            } else if let symbol {
                Image(systemName: symbol).font(.caption2.weight(.semibold)).accessibilityHidden(true)
            }
            Text(text).font(.caption2.weight(.medium)).fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(color)
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(color.opacity(0.15), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(color.opacity(0.32), lineWidth: 0.75) }
    }
}

struct BirdSectionLabel: View {
    let title: String
    var detail: String? = nil

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(title)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(BirdTheme.muted)
            Spacer(minLength: 4)
            if let detail, !detail.isEmpty {
                Text(detail)
                    .font(.caption2)
                    .monospacedDigit()
                    .foregroundStyle(BirdTheme.mark)
            }
        }
        .padding(.horizontal, 4)
        .padding(.top, 4)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// Keep the mounted view (and draft) while hiding sensitive content on Always On.
struct BirdWristPrivacy: ViewModifier {
    var message: String = L("抬腕继续", "Raise wrist to continue")
    @Environment(\.isLuminanceReduced) private var dimmed

    func body(content: Content) -> some View {
        ZStack {
            content
                .opacity(dimmed ? 0 : 1)
                .allowsHitTesting(!dimmed)
                .accessibilityHidden(dimmed)
            if dimmed {
                BirdWristPlaceholder(message: message)
            }
        }
    }
}

struct BirdWristPlaceholder: View {
    var message: String = L("抬腕继续", "Raise wrist to continue")

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: "lock.fill")
                .font(.body.weight(.semibold))
                .foregroundStyle(BirdTheme.mark)
                .frame(width: 36, height: 36)
                .background(BirdTheme.surface, in: Circle())
                .overlay { Circle().strokeBorder(BirdTheme.hairline, lineWidth: 1) }
                .accessibilityHidden(true)
            Text(message)
                .font(.footnote)
                .foregroundStyle(BirdTheme.muted)
                .multilineTextAlignment(.center)
        }
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.black)
        .accessibilityElement(children: .combine)
    }
}

struct BirdEmptyState: View {
    let symbol: String
    let title: String
    let detail: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Image(systemName: symbol)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(BirdTheme.mark)
                .frame(width: 32, height: 32)
                .background(BirdTheme.surface, in: Circle())
                .overlay { Circle().strokeBorder(BirdTheme.hairline, lineWidth: 1) }
                .accessibilityHidden(true)
            Text(title)
                .font(.headline)
                .foregroundStyle(BirdTheme.accent)
                .fixedSize(horizontal: false, vertical: true)
            Text(detail)
                .font(.footnote)
                .foregroundStyle(BirdTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 8)
    }
}

struct BirdMessageView: View {
    let message: TaroBirdWatchCore.WatchMessage
    let botName: String
    let onPhone: () -> Void

    private var own: Bool { message.role == "user" }
    private var isSystem: Bool { message.role == "system" }
    private var attachmentCount: Int { message.attachmentCount ?? 0 }
    private var needsPhoneSummary: Bool {
        message.truncated == true || attachmentCount > 0 || message.hasAdditionalContent == true
    }

    var body: some View {
        if isSystem {
            BirdSurfaceCard(padding: 9) {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "info.circle")
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.mark)
                        .padding(.top, 2)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 4) {
                        if !message.text.isEmpty {
                            Text(message.text)
                                .font(.footnote)
                                .foregroundStyle(BirdTheme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                                .privacySensitive()
                        }
                        Text(message.createdAt, style: .time)
                            .font(.caption2)
                            .monospacedDigit()
                            .foregroundStyle(BirdTheme.muted)
                    }
                }
            }
            .accessibilityElement(children: .contain)
        } else {
            VStack(alignment: own ? .trailing : .leading, spacing: 6) {
                // Compact sender + time metadata row saves vertical height on small watch screens.
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if own {
                        Spacer(minLength: 0)
                        Text(message.createdAt, style: .time)
                            .font(.caption2).monospacedDigit().foregroundStyle(BirdTheme.muted)
                        Text("·").font(.caption2).foregroundStyle(BirdTheme.muted).accessibilityHidden(true)
                        Text(L("你", "You"))
                            .font(.caption2.weight(.medium)).foregroundStyle(BirdTheme.muted)
                    } else {
                        Text(botName)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(BirdTheme.mark)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Text(message.createdAt, style: .time)
                            .font(.caption2).monospacedDigit().foregroundStyle(BirdTheme.muted)
                    }
                }

                if message.truncated == true {
                    BirdStatusPill(
                        text: L("部分正文", "Excerpt"),
                        symbol: "doc.plaintext",
                        color: BirdTheme.mark
                    )
                }

                if own {
                    if !message.text.isEmpty || attachmentCount > 0 {
                        VStack(alignment: .leading, spacing: 6) {
                            if !message.text.isEmpty {
                                Text(message.text)
                                    .font(.body)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            if attachmentCount > 0 {
                                Label(
                                    message.text.isEmpty
                                        ? L("\(attachmentCount) 个附件", "\(attachmentCount) attachments")
                                        : L("另有 \(attachmentCount) 个附件", "\(attachmentCount) attachments"),
                                    systemImage: "paperclip"
                                )
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(BirdTheme.controlInk)
                            }
                        }
                        .padding(.horizontal, 11)
                        .padding(.vertical, 9)
                        .foregroundStyle(BirdTheme.ink)
                        .background(
                            BirdTheme.accent,
                            in: UnevenRoundedRectangle(
                                topLeadingRadius: 16,
                                bottomLeadingRadius: 16,
                                bottomTrailingRadius: 5,
                                topTrailingRadius: 16,
                                style: .continuous
                            )
                        )
                        .padding(.leading, 16)
                        .privacySensitive()
                    }
                } else if !message.text.isEmpty {
                    BirdRichText(source: message.text, onPhone: onPhone)
                        .font(.body)
                        .fixedSize(horizontal: false, vertical: true)
                        .foregroundStyle(BirdTheme.accent)
                        .privacySensitive()
                }

                messageStatusBadge

                // Group truncation, attachments, and additional rich content into one clear continuation card.
                if needsPhoneSummary && !(own && message.truncated != true && message.hasAdditionalContent != true) {
                    continuationCard
                } else if own && attachmentCount > 0 {
                    Button(action: onPhone) {
                        Label(L("在手机查看附件", "View attachments on iPhone"), systemImage: "iphone")
                    }
                    .buttonStyle(BirdButtonStyle(compact: true))
                }
            }
            .frame(maxWidth: .infinity, alignment: own ? .trailing : .leading)
            .accessibilityElement(children: .contain)
        }
    }

    @ViewBuilder private var messageStatusBadge: some View {
        if message.status == "streaming" {
            BirdStatusPill(
                text: L("回复中 · 内容会更新", "Replying · updates live"),
                symbol: "ellipsis.bubble",
                color: BirdTheme.mark
            )
        } else if message.status == "pending" {
            BirdStatusPill(
                text: L("消息待确认", "Message pending"),
                symbol: "clock",
                color: BirdTheme.orange
            )
        } else if message.status == "error" {
            BirdStatusPill(
                text: L("回复中断", "Reply interrupted"),
                symbol: "exclamationmark.triangle.fill",
                color: BirdTheme.orange
            )
        }
    }

    private var continuationCard: some View {
        BirdSurfaceCard(borderColor: BirdTheme.warmHairline, padding: 10) {
            VStack(alignment: .leading, spacing: 6) {
                if message.truncated == true {
                    HStack(spacing: 5) {
                        Text("…").font(.body.weight(.semibold)).foregroundStyle(BirdTheme.mark)
                        Text(L("正文已截短", "Message truncated"))
                            .font(.caption2).foregroundStyle(BirdTheme.muted)
                    }
                    .accessibilityLabel(L("正文已截短", "Message excerpt ends"))
                }
                if attachmentCount > 0 {
                    Label(
                        message.text.isEmpty
                            ? L("\(attachmentCount) 个附件（仅在手机查看）", "\(attachmentCount) attachments (view on iPhone)")
                            : L("另有 \(attachmentCount) 个附件", "\(attachmentCount) more attachments"),
                        systemImage: "paperclip"
                    )
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(BirdTheme.accent)
                }
                if message.hasAdditionalContent == true {
                    Label(L("含图表/卡片等完整内容", "More rich content on iPhone"), systemImage: "rectangle.stack")
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.muted)
                }
                Button(action: onPhone) {
                    HStack(spacing: 6) {
                        Image(systemName: "iphone").font(.caption2.weight(.semibold))
                        Text(L("在手机查看", "Open on iPhone"))
                            .font(.caption2.weight(.semibold))
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(BirdTheme.muted)
                    }
                }
                .buttonStyle(BirdButtonStyle(compact: true))
                .padding(.top, 2)
            }
        }
    }
}
