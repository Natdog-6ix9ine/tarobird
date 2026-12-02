import SwiftUI
import WidgetKit

struct BirdEntry: TimelineEntry {
    var date: Date
    var summary: WidgetSummary
}

struct BirdProvider: TimelineProvider {
    func placeholder(in context: Context) -> BirdEntry { BirdEntry(date: Date(), summary: .empty) }
    func getSnapshot(in context: Context, completion: @escaping (BirdEntry) -> Void) {
        completion(BirdEntry(date: Date(), summary: WidgetSummary.load()))
    }
    func getTimeline(in context: Context, completion: @escaping (Timeline<BirdEntry>) -> Void) {
        let now = Date(), summary = WidgetSummary.load()
        let expiry = summary.updatedAt.addingTimeInterval(900)
        var entries = [BirdEntry(date: now, summary: summary)]
        if expiry > now { entries.append(BirdEntry(date: expiry, summary: .empty)) }
        completion(Timeline(entries: entries, policy: .after(now.addingTimeInterval(900))))
    }
}

struct BirdWidgetView: View {
    @Environment(\.widgetFamily) private var family
    var entry: BirdEntry
    private var available: Bool { entry.summary.enabled && entry.date.timeIntervalSince(entry.summary.updatedAt) < 900 }
    var body: some View {
        Group {
            switch family {
            case .accessoryInline:
                Label(available ? "TaroBird · \(entry.summary.unread) " + L("未读", "unread") : "TaroBird", systemImage: "bubble.left.and.bubble.right")
            case .accessoryCircular:
                ZStack {
                    AccessoryWidgetBackground()
                    VStack(spacing: 1) {
                        Image(systemName: "bubble.left.and.bubble.right.fill").font(.caption)
                        if available { Text("\(min(entry.summary.unread, 99))").font(.headline).privacySensitive() }
                    }
                }
            default:
                VStack(alignment: .leading, spacing: 3) {
                    Label("TaroBird", systemImage: "bubble.left.and.bubble.right.fill").font(.headline)
                    if available {
                        Text("\(entry.summary.unread) " + L("未读", "unread") + " · \(entry.summary.working) " + L("处理中", "working")).font(.caption).privacySensitive()
                        Text(entry.summary.updatedAt, style: .relative).font(.caption2)
                    } else { Text(L("轻点，回到你的助手", "Tap to open your assistant")).font(.caption) }
                }
            }
        }
        .containerBackground(.fill.tertiary, for: .widget)
        .widgetURL(URL(string: "tarobirdwatch://inbox"))
        .accessibilityLabel(available ? "TaroBird · \(entry.summary.unread) " + L("未读", "unread") : "TaroBird")
    }
}

@main
struct TaroBirdWidgets: Widget {
    let kind = "TaroBirdStatus"
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: BirdProvider()) { BirdWidgetView(entry: $0) }
            .configurationDisplayName("TaroBird")
            .description(L("快速打开会话，可选显示未读与处理中数量。", "Quickly open conversations, with optional unread and working counts."))
            .supportedFamilies([.accessoryCircular, .accessoryRectangular, .accessoryInline])
    }
}
