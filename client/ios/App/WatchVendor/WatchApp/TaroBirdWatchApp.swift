import SwiftUI
import TaroBirdWatchCore

@main
struct TaroBirdWatchApp: App {
    @StateObject private var store = WatchStore()
    @Environment(\.scenePhase) private var scenePhase
    @State private var deepLinkNonce = 0
    var body: some Scene {
        WindowGroup {
            WatchRootContent(deepLinkNonce: deepLinkNonce).environmentObject(store).tint(BirdTheme.accent)
                .onChange(of: scenePhase) { _, phase in store.setActive(phase == .active) }
                .onAppear { store.setActive(true) }
                .onOpenURL { url in
                    if url.scheme == "tarobirdwatch" {
                        store.tab = url.host == "inbox" ? 1 : 0
                        deepLinkNonce += 1
                    }
                }
                .task {
                    while !Task.isCancelled {
                        try? await Task.sleep(nanoseconds: 15_000_000_000)
                        if !Task.isCancelled { store.tick() }
                    }
                }
        }
    }
}

struct WatchRootContent: View {
    var deepLinkNonce = 0
    var body: some View {
#if DEBUG
        if WatchPreview.enabled { WatchPreviewRoot(deepLinkNonce: deepLinkNonce) } else { RootView(deepLinkNonce: deepLinkNonce) }
#else
        RootView(deepLinkNonce: deepLinkNonce)
#endif
    }
}

extension RunState {
    var label: String {
        switch self {
        case .idle: return L("随时可聊", "Ready")
        case .working: return L("处理中", "Working")
        case .needsAttention: return L("需要你查看", "Needs attention")
        case .complete: return L("已完成", "Complete")
        case .failed: return L("遇到问题", "Needs a retry")
        }
    }
    var symbol: String {
        switch self {
        case .idle: return "bubble.left"
        case .working: return "hourglass"
        case .needsAttention: return "hand.raised.fill"
        case .complete: return "checkmark.circle"
        case .failed: return "exclamationmark.triangle.fill"
        }
    }
    var color: Color {
        switch self {
        case .idle: return BirdTheme.muted
        case .working: return BirdTheme.mark
        case .needsAttention: return BirdTheme.orange
        case .complete: return BirdTheme.green
        case .failed: return BirdTheme.red
        }
    }
}

extension DeliveryState {
    var label: String {
        switch self {
        case .queued: return L("已存到手表 · 待确认", "Saved on Watch · unconfirmed")
        case .phoneAccepted: return L("手机已接收 · 等待 Host", "On iPhone · awaiting Host")
        case .delivered: return L("Host 已接收", "Received by Host")
        case .rejected: return L("未获接收 · 请在手机查看", "Not accepted · check iPhone")
        case .expired: return L("已过期 · 未再发送", "Expired · no longer sending")
        }
    }
    var shortLabel: String {
        switch self {
        case .queued: return L("待确认", "Queued")
        case .phoneAccepted: return L("手机已收", "On iPhone")
        case .delivered: return L("已送达", "Delivered")
        case .rejected: return L("未接收", "Not accepted")
        case .expired: return L("已过期", "Expired")
        }
    }
    var symbol: String {
        switch self {
        case .queued: return "clock.fill"
        case .phoneAccepted: return "iphone"
        case .delivered: return "checkmark.circle.fill"
        case .rejected: return "exclamationmark.triangle.fill"
        case .expired: return "clock.badge.exclamationmark"
        }
    }
    var color: Color {
        switch self {
        case .queued: return BirdTheme.orange
        case .phoneAccepted: return BirdTheme.mark
        case .delivered: return BirdTheme.green
        case .rejected: return BirdTheme.red
        case .expired: return BirdTheme.orange
        }
    }
}

private extension WatchStore {
    var isConnectionDegraded: Bool {
        if snapshot?.enabled != true { return false }
        return !reachable || snapshot?.hostOnline != true || snapshot?.isStale() == true
    }

    var connectionColor: Color {
        if snapshot?.enabled != true { return BirdTheme.muted }
        if !reachable || snapshot?.hostOnline != true || snapshot?.isStale() == true { return BirdTheme.orange }
        if snapshot?.demo == true { return BirdTheme.mark }
        return BirdTheme.green
    }

    var connectionHint: String? {
        guard snapshot?.enabled == true else { return nil }
        if !reachable {
            return L("离线可读缓存，新消息会先存到手表待发箱。", "Read cache offline; new messages save to the Watch outbox.")
        }
        if snapshot?.hostOnline != true {
            return L("Host 当前离线，发送的消息会先保存在待发箱。", "Host is offline; messages wait in the outbox.")
        }
        if snapshot?.isStale() == true {
            return L("同步内容已超过 5 分钟，建议立即同步最新状态。", "Cached over 5 min ago. Sync for the latest state.")
        }
        return nil
    }
}

enum WatchRoute: Hashable {
    case inbox(Int)
    case settings(Int)
}

struct RootView: View {
    @EnvironmentObject var store: WatchStore
    var deepLinkNonce = 0
    @State private var path = NavigationPath()

    private func syncNavigation(for tab: Int, animated: Bool = true) {
        guard store.snapshot?.enabled == true else {
            if !path.isEmpty { path = NavigationPath() }
            return
        }
        let target: NavigationPath
        switch tab {
        case 1: target = NavigationPath([WatchRoute.inbox(deepLinkNonce)])
        case 2: target = NavigationPath([WatchRoute.settings(deepLinkNonce)])
        default: target = NavigationPath()
        }
        if animated {
            path = target
        } else {
            var transaction = Transaction()
            transaction.disablesAnimations = true
            withTransaction(transaction) { path = target }
        }
    }

    var body: some View {
        // Hierarchical NavigationStack without a verticalPage TabView avoids page-gesture conflicts on long lists.
        NavigationStack(path: $path) {
            Group {
                if store.snapshot?.enabled == true {
                    HomeView()
                } else {
                    SetupView()
                }
            }
            .navigationDestination(for: WatchRoute.self) { route in
                switch route {
                case .inbox: InboxView()
                case .settings: SettingsView()
                }
            }
        }
        .onAppear {
            if store.tab != 0 {
                syncNavigation(for: store.tab, animated: false)
            }
        }
        .onChange(of: store.tab) { _, newTab in
            if newTab == 0 && path.isEmpty { return }
            syncNavigation(for: newTab)
        }
        .onChange(of: deepLinkNonce) { _, _ in
            syncNavigation(for: store.tab)
        }
        .onChange(of: store.snapshot?.enabled) { _, enabled in
            if enabled == true {
                if store.tab != 0 { syncNavigation(for: store.tab, animated: false) }
            } else {
                path = NavigationPath()
                if store.tab != 0 { store.tab = 0 }
            }
        }
        .onChange(of: path) { _, newPath in
            if newPath.isEmpty && store.tab != 0 {
                store.tab = 0
            }
        }
        .alert(L("TaroBird 提示", "TaroBird"), isPresented: Binding(
            get: { store.notice != nil }, set: { if !$0 { store.notice = nil } }
        )) { Button(L("知道了", "OK"), role: .cancel) { store.notice = nil } }
        message: { Text(store.notice ?? "") }
    }
}

struct SetupView: View {
    @EnvironmentObject var store: WatchStore

    var body: some View {
        ScrollView {
            VStack(spacing: 10) {
                Image("BirdMark")
                    .resizable()
                    .scaledToFit()
                    .frame(width: 44, height: 44)
                    .accessibilityHidden(true)

                VStack(spacing: 4) {
                    Text(L("连接你的 iPhone", "Connect your iPhone"))
                        .font(.headline)
                        .foregroundStyle(BirdTheme.accent)
                        .multilineTextAlignment(.center)
                    BirdStatusPill(
                        text: store.reachable ? L("已检测到 iPhone", "iPhone reachable") : L("等待连接 iPhone", "Waiting for iPhone"),
                        dot: true,
                        color: store.reachable ? BirdTheme.green : BirdTheme.orange
                    )
                }

                BirdSurfaceCard(padding: 10) {
                    setupStep("1", L("在配对 iPhone 打开 TaroBird", "Open TaroBird on paired iPhone"))
                    setupStep("2", L("开启 Apple Watch 同步", "Enable Apple Watch sync"))
                    setupStep("3", L("选择要在手表显示的会话", "Choose conversations to sync"))
                    Text(L("沿用手机主机连接，无需重复扫码或输入密钥。", "Uses your iPhone's host link. No second QR code or key needed."))
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 2)
                }

                Button { store.refresh() } label: {
                    if store.syncing {
                        HStack(spacing: 6) {
                            ProgressView()
                            Text(L("正在同步…", "Syncing…"))
                        }
                    } else {
                        Label(L("立即同步", "Sync now"), systemImage: "arrow.triangle.2.circlepath")
                    }
                }
                .buttonStyle(BirdButtonStyle(prominent: true))
                .disabled(store.syncing)

                NavigationLink { HelpView() } label: {
                    Label(L("连接帮助", "Connection help"), systemImage: "questionmark.circle")
                }
                .buttonStyle(BirdButtonStyle(compact: true))
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 10)
        }
        .navigationTitle("TaroBird")
        .toolbarTitleDisplayMode(.inline)
    }

    private func setupStep(_ number: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 7) {
            Text(number)
                .font(.caption2.weight(.bold))
                .monospacedDigit()
                .foregroundStyle(BirdTheme.controlInk)
                .frame(width: 17, height: 17)
                .background(BirdTheme.control, in: Circle())
                .accessibilityHidden(true)
            Text(text)
                .font(.footnote)
                .foregroundStyle(BirdTheme.accent)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct HomeView: View {
    @EnvironmentObject var store: WatchStore
    @Environment(\.isLuminanceReduced) private var dimmed

    private var attention: [WatchConversation] {
        store.conversations.filter { conversation in
            (conversation.state == .failed || conversation.state == .needsAttention || conversation.state == .working)
                && !store.questions.contains(where: { $0.conversationId == conversation.id })
        }
        .sorted { lhs, rhs in
            let leftRank = priorityRank(lhs.state), rightRank = priorityRank(rhs.state)
            if leftRank != rightRank { return leftRank < rightRank }
            return lhs.updatedAt > rhs.updatedAt
        }
    }

    private func priorityRank(_ state: RunState) -> Int {
        switch state {
        case .failed: return 0
        case .needsAttention: return 1
        case .working: return 2
        case .complete, .idle: return 3
        }
    }

    private var hasOutboxFailure: Bool {
        store.state.outbox.items.contains { $0.state == .rejected || $0.state == .expired }
    }

    private var promoteOutbox: Bool {
        store.pending > 0 || hasOutboxFailure
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                homeStatusHeader

                NavigationLink { ConversationPicker() } label: {
                    Label(L("语音发消息", "Voice message"), systemImage: "mic.fill")
                }
                .buttonStyle(BirdButtonStyle(prominent: true))
                .accessibilityHint(L("选择会话后，使用系统听写或键盘输入", "Choose a conversation, then use system dictation or the keyboard"))

                // Pending Ask User Questions sit immediately below the primary voice CTA.
                ForEach(Array(store.questions.prefix(3))) { form in
                    homeQuestionCard(form)
                }

                if store.questions.count > 3 {
                    NavigationLink { QuestionInboxView() } label: {
                        HStack(spacing: 6) {
                            Label(L("查看全部提问", "All questions"), systemImage: "questionmark.bubble")
                                .font(.footnote.weight(.semibold))
                            Spacer(minLength: 4)
                            Text("\(store.questions.count)")
                                .font(.caption2.weight(.semibold))
                                .monospacedDigit()
                                .foregroundStyle(BirdTheme.orange)
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(BirdTheme.muted)
                        }
                    }
                    .buttonStyle(BirdCardButtonStyle(accentBorder: BirdTheme.orange.opacity(0.35)))
                }

                if promoteOutbox {
                    outboxLinkCard(highlighted: true)
                }

                if !attention.isEmpty {
                    BirdSectionLabel(title: L("值得关注", "At a glance"), detail: "\(attention.count)")
                    ForEach(Array(attention.prefix(store.questions.isEmpty ? 3 : 2))) { conversation in
                        homeAttentionCard(conversation)
                    }
                } else if store.questions.isEmpty {
                    if store.conversations.isEmpty {
                        BirdEmptyState(
                            symbol: "bubble.left.and.bubble.right",
                            title: L("还没有同步会话", "No conversations synced"),
                            detail: L("在 iPhone 选择会话后，点下方同步。", "Choose conversations on iPhone, then sync below.")
                        )
                        Button { store.refresh() } label: {
                            Label(L("立即同步", "Sync now"), systemImage: "arrow.clockwise")
                        }
                        .buttonStyle(BirdButtonStyle(compact: true))
                        .disabled(store.syncing)
                    } else {
                        BirdSurfaceCard(padding: 10) {
                            HStack(spacing: 7) {
                                Image(systemName: "checkmark.circle.fill")
                                    .font(.footnote)
                                    .foregroundStyle(BirdTheme.green)
                                    .accessibilityHidden(true)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(L("暂时没有待处理", "All caught up"))
                                        .font(.footnote.weight(.semibold))
                                        .foregroundStyle(BirdTheme.accent)
                                    Text(L("新进展和提问会第一时间显示在这里。", "Updates and questions will show up here."))
                                        .font(.caption2)
                                        .foregroundStyle(BirdTheme.muted)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                    }
                }

                if let warning = store.connectionHint {
                    BirdSurfaceCard(borderColor: BirdTheme.orange.opacity(0.45), tintFill: BirdTheme.orangeSoft, padding: 10) {
                        HStack(alignment: .top, spacing: 6) {
                            Image(systemName: store.reachable ? "clock.badge.exclamationmark" : "iphone.slash")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(BirdTheme.orange)
                                .padding(.top, 2)
                                .accessibilityHidden(true)
                            Text(warning)
                                .font(.caption2)
                                .foregroundStyle(BirdTheme.accent)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if store.reachable && store.snapshot?.isStale() == true {
                            Button { store.refresh() } label: {
                                Label(L("立即同步", "Sync now"), systemImage: "arrow.clockwise")
                            }
                            .buttonStyle(BirdButtonStyle(compact: true))
                            .disabled(store.syncing)
                        }
                    }
                }

                // Explicit hierarchical navigation for Conversations, Outbox, and Settings.
                if !store.conversations.isEmpty {
                    let showUnread = !dimmed && !store.hidePreview && (store.snapshot?.unread ?? 0) > 0
                    let unreadValue = store.snapshot?.unread ?? 0
                    let unreadText = unreadValue > 99 ? "99+" : "\(unreadValue)"
                    NavigationLink(value: WatchRoute.inbox(0)) {
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 6) {
                                Image(systemName: "bubble.left.and.bubble.right")
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(BirdTheme.accent)
                                    .accessibilityHidden(true)
                                Text(L("全部会话", "Conversations"))
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(BirdTheme.accent)
                                    .fixedSize()
                                Spacer(minLength: 6)
                                if showUnread {
                                    Text(unreadText)
                                        .font(.caption2.weight(.semibold))
                                        .monospacedDigit()
                                        .foregroundStyle(BirdTheme.ink)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(BirdTheme.accent, in: Capsule())
                                        .fixedSize()
                                } else {
                                    Text("\(store.conversations.count)")
                                        .font(.caption2)
                                        .monospacedDigit()
                                        .foregroundStyle(BirdTheme.muted)
                                        .fixedSize()
                                }
                                Image(systemName: "chevron.right")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(BirdTheme.muted)
                                    .accessibilityHidden(true)
                            }
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Image(systemName: "bubble.left.and.bubble.right")
                                        .font(.footnote.weight(.semibold))
                                        .foregroundStyle(BirdTheme.accent)
                                        .accessibilityHidden(true)
                                    Text(L("全部会话", "Conversations"))
                                        .font(.footnote.weight(.semibold))
                                        .foregroundStyle(BirdTheme.accent)
                                        .fixedSize(horizontal: false, vertical: true)
                                    Spacer(minLength: 4)
                                    Image(systemName: "chevron.right")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(BirdTheme.muted)
                                        .accessibilityHidden(true)
                                }
                                Text(showUnread
                                     ? L("\(unreadText) 条未读 · 共 \(store.conversations.count) 个会话", "\(unreadText) unread · \(store.conversations.count) total")
                                     : L("共 \(store.conversations.count) 个会话", "\(store.conversations.count) conversations"))
                                    .font(.caption2)
                                    .monospacedDigit()
                                    .foregroundStyle(BirdTheme.muted)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    .buttonStyle(BirdCardButtonStyle())
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(
                        showUnread
                            ? L("全部会话，\(unreadValue) 条未读", "Conversations, \(unreadValue) unread")
                            : L("全部会话，\(store.conversations.count) 个", "Conversations, \(store.conversations.count)")
                    )
                }

                if !promoteOutbox {
                    outboxLinkCard(highlighted: false)
                }

                settingsLinkCard

                if let date = store.snapshot?.generatedAt {
                    HStack(spacing: 4) {
                        Text(store.hostLabel)
                            .lineLimit(1)
                        Text("·")
                        Text(date, style: .relative)
                    }
                    .font(.caption2)
                    .foregroundStyle(BirdTheme.muted)
                    .padding(.horizontal, 4)
                    .padding(.top, 2)
                }
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 10)
        }
        .navigationTitle("TaroBird")
        .toolbarTitleDisplayMode(.inline)
    }

    private var homeStatusHeader: some View {
        HStack(spacing: 8) {
            Image("BirdMark")
                .resizable()
                .scaledToFit()
                .frame(width: 26, height: 26)
                .accessibilityHidden(true)

            if store.isConnectionDegraded {
                BirdStatusPill(text: store.connectionLabel, dot: true, color: BirdTheme.orange)
            } else {
                HStack(spacing: 5) {
                    Circle()
                        .fill(store.connectionColor)
                        .frame(width: 6, height: 6)
                        .accessibilityHidden(true)
                    Text(store.connectionLabel)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(BirdTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 2)
        .accessibilityElement(children: .combine)
    }

    private func homeQuestionCard(_ form: WatchQuestionForm) -> some View {
        let conversation = store.conversations.first(where: { $0.id == form.conversationId })
        let submission = store.questionSubmission(form.id)
        let badgeColor: Color = submission?.state == .delivered ? BirdTheme.green : BirdTheme.orange
        let badgeSymbol = form.phoneOnlyReason != nil ? "iphone" : "questionmark.bubble.fill"
        let badgeText = submission?.state.shortLabel ?? (form.phoneOnlyReason != nil ? L("手机回答", "Answer on iPhone") : L("等你回答", "Your answer needed"))

        return NavigationLink { QuestionView(form: form) } label: {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 5) {
                    Image(systemName: badgeSymbol)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(badgeColor)
                    Text(badgeText)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(badgeColor)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    if form.questions.count > 1 {
                        Text(L("\(form.questions.count) 题", "\(form.questions.count) Qs"))
                            .font(.caption2)
                            .monospacedDigit()
                            .foregroundStyle(BirdTheme.mark)
                    }
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(BirdTheme.muted)
                }
                Text(conversation?.title ?? "TaroBird")
                    .font(.headline)
                    .foregroundStyle(BirdTheme.accent)
                    .lineLimit(2)
                    .privacySensitive()
                HStack(spacing: 4) {
                    if let botName = conversation?.botName {
                        Text(botName)
                            .font(.caption2)
                            .foregroundStyle(BirdTheme.mark)
                            .lineLimit(1)
                    }
                    if !dimmed && !store.hidePreview, let prompt = form.questions.first?.prompt, !prompt.isEmpty {
                        Text("· " + prompt)
                            .font(.caption2)
                            .foregroundStyle(BirdTheme.muted)
                            .lineLimit(1)
                            .privacySensitive()
                    }
                }
            }
        }
        .buttonStyle(BirdCardButtonStyle(accentBorder: badgeColor.opacity(0.45), tintFill: badgeColor.opacity(0.08)))
    }

    private func homeAttentionCard(_ conversation: WatchConversation) -> some View {
        NavigationLink { ConversationView(id: conversation.id) } label: {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 5) {
                    Image(systemName: conversation.state.symbol)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(conversation.state.color)
                    Text(conversation.state.label)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(conversation.state.color)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    if conversation.unread > 0 {
                        Text(conversation.unread > 99 ? "99+" : "\(conversation.unread)")
                            .font(.caption2.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(BirdTheme.ink)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(BirdTheme.accent, in: Capsule())
                    }
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(BirdTheme.muted)
                }
                Text(conversation.botName)
                    .font(.caption2)
                    .foregroundStyle(BirdTheme.mark)
                    .lineLimit(1)
                Text(conversation.title)
                    .font(.headline)
                    .foregroundStyle(BirdTheme.accent)
                    .lineLimit(2)
                    .privacySensitive()
                if !dimmed && !store.hidePreview && !conversation.preview.isEmpty {
                    Text(conversation.preview)
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.muted)
                        .lineLimit(2)
                        .privacySensitive()
                }
            }
        }
        .buttonStyle(BirdCardButtonStyle(accentBorder: conversation.state == .failed ? BirdTheme.red.opacity(0.45) : nil))
    }

    private func outboxLinkCard(highlighted: Bool) -> some View {
        let tone: Color = hasOutboxFailure ? BirdTheme.red : BirdTheme.orange
        let titleColor: Color = highlighted ? tone : BirdTheme.accent
        let pendingText = store.pending > 99 ? "99+" : "\(store.pending)"
        let totalCount = store.state.outbox.items.count
        let statusSubtitle: String = if store.pending > 0 {
            L("\(store.pending) 条待确认", "\(store.pending) pending")
        } else if hasOutboxFailure {
            L("有未接收记录，请查看", "Delivery issue · check outbox")
        } else {
            L("\(totalCount) 条记录", "\(totalCount) records")
        }

        return NavigationLink { OutboxView() } label: {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) {
                    Image(systemName: "tray.and.arrow.up")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(titleColor)
                        .accessibilityHidden(true)
                    Text(L("待发箱", "Outbox"))
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(titleColor)
                        .fixedSize()
                    Spacer(minLength: 6)
                    if store.pending > 0 {
                        Text(pendingText)
                            .font(.caption2.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(BirdTheme.ink)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(tone, in: Capsule())
                            .fixedSize()
                    } else if hasOutboxFailure {
                        Image(systemName: "exclamationmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(BirdTheme.red)
                            .accessibilityHidden(true)
                    } else {
                        Text("\(totalCount)")
                            .font(.caption2)
                            .monospacedDigit()
                            .foregroundStyle(BirdTheme.muted)
                            .fixedSize()
                    }
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(BirdTheme.muted)
                        .accessibilityHidden(true)
                }

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Image(systemName: "tray.and.arrow.up")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(titleColor)
                            .accessibilityHidden(true)
                        Text(L("待发箱", "Outbox"))
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(titleColor)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(BirdTheme.muted)
                            .accessibilityHidden(true)
                    }
                    Text(statusSubtitle)
                        .font(.caption2.weight(highlighted ? .semibold : .regular))
                        .monospacedDigit()
                        .foregroundStyle(highlighted ? tone : BirdTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .buttonStyle(BirdCardButtonStyle(
            accentBorder: highlighted ? tone.opacity(0.48) : nil,
            tintFill: highlighted ? (hasOutboxFailure ? BirdTheme.redSoft : BirdTheme.orangeSoft).opacity(0.55) : nil
        ))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(L("待发箱，", "Outbox, ") + statusSubtitle)
    }

    private var settingsLinkCard: some View {
        NavigationLink(value: WatchRoute.settings(0)) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) {
                    Image(systemName: "gearshape")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(BirdTheme.accent)
                        .accessibilityHidden(true)
                    Text(L("设置", "Settings"))
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(BirdTheme.accent)
                        .fixedSize()
                    Spacer(minLength: 6)
                    if store.isConnectionDegraded {
                        Circle()
                            .fill(BirdTheme.orange)
                            .frame(width: 6, height: 6)
                            .accessibilityHidden(true)
                    }
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(BirdTheme.muted)
                        .accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Image(systemName: "gearshape")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(BirdTheme.accent)
                            .accessibilityHidden(true)
                        Text(L("设置", "Settings"))
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(BirdTheme.accent)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(BirdTheme.muted)
                            .accessibilityHidden(true)
                    }
                    Text(L("同步与隐私", "Sync & privacy"))
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .buttonStyle(BirdCardButtonStyle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(L("设置，同步与隐私", "Settings, sync and privacy"))
    }
}

extension WatchConversation {
    /// Stable short identifier matching the iPhone picker's trailing 6 characters.
    var shortIDTag: String { "#" + String(id.suffix(6)) }

    var duplicateDisambiguationLabel: String {
        L("同名 ", "Same name ") + shortIDTag + " · " + updatedAt.formatted(.dateTime.month(.twoDigits).day(.twoDigits).hour().minute())
    }
}

struct InboxView: View {
    var body: some View { ConversationDirectory() }
}

struct ConversationRow: View {
    let conversation: WatchConversation
    var duplicate = false
    var pinned = false
    var hasQuestion = false
    var hasDraft = false
    @EnvironmentObject var store: WatchStore
    @Environment(\.isLuminanceReduced) private var dimmed

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                if pinned {
                    Image(systemName: "pin.fill")
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.mark)
                        .accessibilityLabel(L("常用", "Pinned"))
                }
                Text(conversation.botName)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(BirdTheme.mark)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if conversation.unread > 0 {
                    Text(conversation.unread > 99 ? "99+" : "\(conversation.unread)")
                        .font(.caption2.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(BirdTheme.ink)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(BirdTheme.accent, in: Capsule())
                        .accessibilityLabel("\(conversation.unread) " + L("条未读", "unread"))
                } else {
                    Text(conversation.updatedAt, style: .time)
                        .font(.caption2)
                        .monospacedDigit()
                        .foregroundStyle(BirdTheme.muted)
                }
            }

            Text(conversation.title)
                .font(.headline)
                .foregroundStyle(BirdTheme.accent)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
                .privacySensitive()

            if duplicate {
                HStack(alignment: .top, spacing: 4) {
                    Image(systemName: "clock")
                        .font(.caption2.weight(.semibold))
                        .padding(.top, 2)
                        .accessibilityHidden(true)
                    Text(conversation.duplicateDisambiguationLabel)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .font(.caption2.weight(.medium))
                .foregroundStyle(BirdTheme.orange)
                .monospacedDigit()
            }

            if !dimmed && !store.hidePreview && !conversation.preview.isEmpty {
                Text(conversation.preview)
                    .font(.caption2)
                    .foregroundStyle(BirdTheme.muted)
                    .lineLimit(2)
                    .privacySensitive()
            }

            HStack(spacing: 6) {
                if hasQuestion {
                    Label(L("等你回答", "Answer needed"), systemImage: "questionmark.bubble.fill")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(BirdTheme.orange)
                } else if conversation.state != .idle {
                    Label(conversation.state.label, systemImage: conversation.state.symbol)
                        .font(.caption2)
                        .foregroundStyle(conversation.state.color)
                }
                Spacer(minLength: 0)
                if hasDraft {
                    Text(L("草稿", "Draft"))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(BirdTheme.mark)
                }
                if !conversation.canSend {
                    Label(L("只读", "Read-only"), systemImage: "lock.fill")
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.muted)
                }
            }
        }
        .padding(.vertical, 5)
        .accessibilityElement(children: .combine)
    }
}

struct ConversationPicker: View {
    var body: some View { ConversationDirectory(choosingRecipient: true) }
}

struct ConversationView: View {
    let id: String
    @EnvironmentObject var store: WatchStore
    @Environment(\.isLuminanceReduced) private var dimmed

    var body: some View {
        Group {
            if let item = store.conversations.first(where: { $0.id == id }) {
                let itemQuestions = store.questions.filter { $0.conversationId == id }
                let hasDraft = !(store.state.drafts[item.id]?.text ?? "").isEmpty
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        ForEach(itemQuestions) { form in
                            NavigationLink { QuestionView(form: form) } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: "questionmark.bubble.fill")
                                        .font(.footnote.weight(.semibold))
                                        .foregroundStyle(BirdTheme.orange)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(L("回答助手提问", "Answer question"))
                                            .font(.footnote.weight(.semibold))
                                            .foregroundStyle(BirdTheme.accent)
                                        if let prompt = form.questions.first?.prompt, !prompt.isEmpty {
                                            Text(prompt)
                                                .font(.caption2)
                                                .foregroundStyle(BirdTheme.muted)
                                                .lineLimit(1)
                                                .privacySensitive()
                                        }
                                    }
                                    Spacer(minLength: 4)
                                    Image(systemName: "chevron.right")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(BirdTheme.muted)
                                }
                            }
                            .buttonStyle(BirdCardButtonStyle(accentBorder: BirdTheme.orange.opacity(0.55), tintFill: BirdTheme.orangeSoft.opacity(0.55)))
                        }

                        if item.state != .complete && item.state != .idle {
                            BirdStatusPill(text: item.state.label, symbol: item.state.symbol, color: item.state.color)
                        }

                        if item.messages.isEmpty {
                            if item.preview.isEmpty {
                                BirdEmptyState(
                                    symbol: "bubble.left",
                                    title: L("暂时没有消息", "No messages yet"),
                                    detail: L("可以直接语音回复，或在手机查看完整记录。", "Dictate a reply or open iPhone for full history.")
                                )
                            } else {
                                BirdSurfaceCard {
                                    Text(item.botName)
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(BirdTheme.mark)
                                    Text(item.preview)
                                        .font(.body)
                                        .foregroundStyle(BirdTheme.accent)
                                        .fixedSize(horizontal: false, vertical: true)
                                        .privacySensitive()
                                }
                            }
                        } else {
                            ForEach(Array(item.messages.enumerated()), id: \.element.id) { index, message in
                                BirdMessageView(message: message, botName: item.botName) { store.handoff(item) }
                                if index + 1 < item.messages.count {
                                    Rectangle()
                                        .fill(Color.white.opacity(0.06))
                                        .frame(height: 0.5)
                                }
                            }
                        }

                        VStack(alignment: .leading, spacing: 8) {
                            Text(L("显示最近最多 6 条 · \(store.hostLabel)。完整历史和复杂内容可在手机查看。", "Up to 6 recent messages · \(store.hostLabel). Continue on iPhone for full history."))
                                .font(.caption2)
                                .foregroundStyle(BirdTheme.muted)
                                .fixedSize(horizontal: false, vertical: true)

                            if item.canSend {
                                NavigationLink { ComposeView(conversation: item) } label: {
                                    Label(
                                        hasDraft ? L("继续编辑草稿", "Resume draft") : L("回复", "Reply"),
                                        systemImage: hasDraft ? "pencil" : "arrowshape.turn.up.left.fill"
                                    )
                                }
                                .buttonStyle(BirdButtonStyle(prominent: true))
                            } else {
                                BirdSurfaceCard(padding: 9) {
                                    Label(L("此会话在手表为只读，回复请前往手机。", "Read-only on Watch. Reply on iPhone."), systemImage: "lock.fill")
                                        .font(.caption2)
                                        .foregroundStyle(BirdTheme.muted)
                                }
                            }

                            if item.unread > 0 && item.readSeq != nil {
                                Button { store.markRead(item) } label: {
                                    Label(L("标为已读", "Mark as read"), systemImage: "checkmark.message")
                                }
                                .buttonStyle(BirdButtonStyle(compact: true))
                                .accessibilityHint(L("仅清除当前已同步到的未读数，新消息仍会提示", "Clears unread up to the synced point; newer messages stay unread"))
                            }

                            Button { store.handoff(item) } label: {
                                Label(L("在手机继续", "Continue on iPhone"), systemImage: "iphone")
                            }
                            .buttonStyle(BirdButtonStyle(compact: true))

                            let isPinned = store.state.pinned.contains(item.id)
                            Button { store.togglePin(item.id) } label: {
                                Label(isPinned ? L("取消置顶", "Unpin") : L("设为常用会话", "Pin conversation"),
                                      systemImage: isPinned ? "pin.slash" : "pin")
                            }
                            .buttonStyle(BirdButtonStyle(compact: true))
                        }
                        .padding(.top, 2)
                    }
                    .padding(.horizontal, 8)
                    .padding(.bottom, 10)
                }
                .modifier(BirdWristPrivacy(message: L("抬腕查看消息", "Raise wrist to read")))
                .navigationTitle(dimmed ? "TaroBird" : item.title)
                .toolbarTitleDisplayMode(.inline)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        BirdEmptyState(
                            symbol: "bubble.left.and.exclamationmark.bubble.right",
                            title: L("会话已移除", "Conversation removed"),
                            detail: L("该会话已不在当前同步目录中，请返回并刷新。", "This conversation is no longer synced. Go back and refresh.")
                        )
                    }
                    .padding(.horizontal, 8)
                }
                .navigationTitle("TaroBird")
                .toolbarTitleDisplayMode(.inline)
            }
        }
    }
}

struct ComposeView: View {
    let conversation: WatchConversation
    @EnvironmentObject var store: WatchStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.isLuminanceReduced) private var dimmed
    private enum SaveNoticeState {
        case sending
        case phoneUnavailable
        case hostOffline

        var title: String {
            switch self {
            case .sending: return L("消息已保存", "Message saved")
            case .phoneUnavailable, .hostOffline: return L("已存到待发箱", "Saved to outbox")
            }
        }

        var message: String {
            switch self {
            case .sending:
                return L("正在发送，可在待发箱查看手机和 Host 接收状态。", "Sending now. Check the outbox for iPhone and Host receipts.")
            case .phoneUnavailable:
                return L("连接恢复后会尝试发送。可在待发箱查看手机和 Host 接收状态。", "We will try when connected. Check the outbox for iPhone and Host receipts.")
            case .hostOffline:
                return L("Host 当前离线，连接恢复后会尝试发送。可在待发箱查看手机和 Host 接收状态。", "Host is offline. We will try when connected. Check the outbox for iPhone and Host receipts.")
            }
        }
    }

    @State private var text = ""
    @State private var confirm = false
    @State private var saved = false
    @State private var saveNotice: SaveNoticeState = .phoneUnavailable
    @State private var loaded = false
    @State private var scope: String?

    private var trimmedEmpty: Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    private var overLimit: Bool {
        text.count > Wire.maxText || text.utf8.count > 4000
    }
    private var valid: Bool { !trimmedEmpty && !overLimit }
    private var isDuplicate: Bool {
        store.conversations.filter { $0.botName == conversation.botName && $0.title == conversation.title }.count > 1
    }
    private var scopeChanged: Bool {
        loaded && scope != store.snapshot?.scope
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    // Compact recipient identity card stays anchored at compose-top.
                    recipientCard

                    if isDuplicate {
                        NavigationLink { ConversationView(id: conversation.id) } label: {
                            HStack(alignment: .top, spacing: 6) {
                                Image(systemName: "clock")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(BirdTheme.orange)
                                    .padding(.top, 2)
                                    .accessibilityHidden(true)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(conversation.duplicateDisambiguationLabel)
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(BirdTheme.orange)
                                        .monospacedDigit()
                                        .fixedSize(horizontal: false, vertical: true)
                                    Text(L("先看内容", "Check context"))
                                        .font(.caption2)
                                        .foregroundStyle(BirdTheme.muted)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                Spacer(minLength: 4)
                                Image(systemName: "chevron.right")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(BirdTheme.orange)
                                    .padding(.top, 2)
                            }
                        }
                        .buttonStyle(BirdCardButtonStyle(accentBorder: BirdTheme.orange.opacity(0.5), tintFill: BirdTheme.orangeSoft.opacity(0.5)))
                    }

                    if scopeChanged {
                        BirdStatusPill(
                            text: L("账号已变化，请返回重新选择会话", "Account changed. Choose again."),
                            symbol: "exclamationmark.triangle.fill",
                            color: BirdTheme.orange
                        )
                    }

                    if !store.reachable {
                        BirdStatusPill(
                            text: L("离线 · 先存到手表待发箱", "Offline · saves to Watch outbox"),
                            symbol: "tray.and.arrow.up",
                            color: BirdTheme.orange
                        )
                    }

                    if text.isEmpty {
                        emptyComposeControls
                    } else {
                        draftComposeControls
                    }
                }
                .id("compose-top")
                .padding(.horizontal, 8)
                .padding(.bottom, 10)
            }
            .onChange(of: text) { old, new in
                if old.isEmpty && !new.isEmpty {
                    proxy.scrollTo("compose-top", anchor: .top)
                }
            }
        }
        .modifier(BirdWristPrivacy(message: L("抬腕继续编辑", "Raise wrist to continue")))
        .navigationTitle(dimmed ? "TaroBird" : L("新消息", "Message"))
        .toolbarTitleDisplayMode(.inline)
        .onAppear {
            if !loaded {
                scope = store.snapshot?.scope
                text = store.state.drafts[conversation.id]?.text ?? ""
                loaded = true
            }
        }
        .task(id: text) {
            do {
                try await Task.sleep(nanoseconds: 400_000_000)
                if loaded { store.saveDraft(text, conversation: conversation, scope: scope) }
            } catch { /* A new edit replaces the pending debounce. */ }
        }
        .onDisappear { if loaded { store.saveDraft(text, conversation: conversation, scope: scope) } }
        .navigationDestination(isPresented: $confirm) {
            MessageReviewView(
                conversation: conversation,
                text: text,
                isDuplicate: isDuplicate,
                canSend: scope == store.snapshot?.scope
            ) {
                if store.send(text: text, to: conversation, scope: scope) {
                    if !store.reachable {
                        saveNotice = .phoneUnavailable
                    } else if store.snapshot?.hostOnline != true {
                        saveNotice = .hostOffline
                    } else {
                        saveNotice = .sending
                    }
                    text = ""
                    confirm = false
                    saved = true
                }
            } edit: {
                confirm = false
            }
            .navigationTitle(L("检查消息", "Review"))
            .toolbarTitleDisplayMode(.inline)
        }
        .alert(saveNotice.title, isPresented: $saved) {
            Button(L("完成", "Done")) { dismiss() }
        } message: {
            Text(saveNotice.message)
        }
    }

    private var recipientCard: some View {
        BirdSurfaceCard(padding: text.isEmpty ? 9 : 8) {
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Text(L("发给", "To"))
                    .font(.caption2)
                    .foregroundStyle(BirdTheme.muted)
                Text(conversation.botName)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(BirdTheme.accent)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if !text.isEmpty {
                    Text(L("草稿", "Draft"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(BirdTheme.mark)
                }
            }
            Text(conversation.title + " · " + store.hostLabel)
                .font(.caption2)
                .foregroundStyle(BirdTheme.muted)
                .lineLimit(text.isEmpty ? 2 : 1)
                .fixedSize(horizontal: false, vertical: text.isEmpty)
                .privacySensitive()
        }
    }

    @ViewBuilder private var emptyComposeControls: some View {
        TextFieldLink(prompt: Text(L("说出要发送的消息", "Say your message"))) {
            Label(L("语音输入", "Dictate message"), systemImage: "mic.fill")
        } onSubmit: { value in
            applyDictation(value)
        }
        .buttonStyle(BirdButtonStyle(prominent: true))

        Text(L("点系统键盘麦克风听写；识别后可修改，确认才会发送。", "Tap the keyboard mic to dictate. Review or edit before sending."))
            .font(.caption2)
            .foregroundStyle(BirdTheme.muted)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 3)

        BirdSectionLabel(title: L("不方便说话时", "Quick replies"))

        ForEach([
            L("帮我总结一下", "Summarize this"),
            L("现在进展如何？", "How is it going?"),
            L("请继续", "Please continue")
        ], id: \.self) { reply in
            Button { text = reply } label: {
                HStack(spacing: 6) {
                    Text(reply)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(BirdTheme.accent)
                    Spacer(minLength: 4)
                    Image(systemName: "plus.circle")
                        .font(.caption)
                        .foregroundStyle(BirdTheme.mark)
                        .accessibilityHidden(true)
                }
            }
            .buttonStyle(BirdCardButtonStyle())
        }

        TextField(L("也可以输入文字", "Or type a message"), text: $text)
            .font(.footnote)
            .accessibilityLabel(L("文字输入", "Type a message"))

        if !isDuplicate {
            NavigationLink { ConversationView(id: conversation.id) } label: {
                HStack(spacing: 6) {
                    Label(L("先看聊天记录", "View recent messages"), systemImage: "bubble.left.and.bubble.right")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(BirdTheme.muted)
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.right")
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.muted)
                }
            }
            .buttonStyle(BirdCardButtonStyle())
        }
    }

    @ViewBuilder private var draftComposeControls: some View {
        BirdSurfaceCard(borderColor: valid ? BirdTheme.warmHairline : BirdTheme.red.opacity(0.65), padding: 9) {
            HStack(alignment: .firstTextBaseline) {
                Text(L("识别与编辑", "Review & edit"))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(BirdTheme.mark)
                Spacer(minLength: 4)
                Text("\(text.count)/\(Wire.maxText)")
                    .font(.caption2)
                    .monospacedDigit()
                    .foregroundStyle(overLimit ? BirdTheme.red : (trimmedEmpty ? BirdTheme.orange : BirdTheme.muted))
            }

            TextField(L("编辑消息内容", "Edit message"), text: $text, axis: .vertical)
                .font(.body)
                .accessibilityLabel(L("识别文字，可编辑", "Editable transcription"))
                .privacySensitive()
                .id("transcript")
        }

        if overLimit {
            BirdStatusPill(
                text: L("超出长度上限（最多 500 字），请精简后再发送", "Over 500-character limit. Shorten before sending."),
                symbol: "exclamationmark.circle.fill",
                color: BirdTheme.red
            )
        } else if trimmedEmpty {
            BirdStatusPill(
                text: L("消息内容不能为空白", "Message cannot be blank"),
                symbol: "exclamationmark.circle.fill",
                color: BirdTheme.orange
            )
        }

        Button { confirm = true } label: {
            Label(L("检查并发送", "Review and send"), systemImage: "paperplane.fill")
        }
        .buttonStyle(BirdButtonStyle(prominent: true))
        .disabled(!valid || scopeChanged)

        HStack(spacing: 6) {
            TextFieldLink(prompt: Text(L("重新说出消息", "Say your message again"))) {
                Label(L("重新说一遍", "Dictate again"), systemImage: "mic.fill")
            } onSubmit: { value in
                applyDictation(value)
            }
            .buttonStyle(BirdButtonStyle(compact: true))

            Button { text = "" } label: {
                Image(systemName: "trash")
                    .accessibilityLabel(L("清空草稿", "Clear draft"))
            }
            .buttonStyle(BirdButtonStyle(destructive: true, compact: true))
            .frame(width: 48)
        }
    }

    private func applyDictation(_ value: String) {
        if !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            text = value
        } else {
            store.notice = L("没有识别到文字，原草稿已保留。", "No text recognized. Your draft is kept.")
        }
    }
}

struct MessageReviewView: View {
    @EnvironmentObject var store: WatchStore
    let conversation: WatchConversation
    let text: String
    var isDuplicate = false
    let canSend: Bool
    let send: () -> Void
    let edit: () -> Void

    private var offlineOrHostDown: Bool {
        !store.reachable || store.snapshot?.hostOnline != true
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                BirdSurfaceCard(padding: 8) {
                    HStack(alignment: .firstTextBaseline, spacing: 5) {
                        Text(L("发给", "To"))
                            .font(.caption2)
                            .foregroundStyle(BirdTheme.muted)
                        Text(conversation.botName)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(BirdTheme.accent)
                            .lineLimit(1)
                    }
                    Text(conversation.title + " · " + store.hostLabel)
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                        .privacySensitive()
                    if isDuplicate {
                        HStack(alignment: .top, spacing: 4) {
                            Image(systemName: "clock")
                                .font(.caption2.weight(.semibold))
                                .padding(.top, 2)
                                .accessibilityHidden(true)
                            Text(conversation.duplicateDisambiguationLabel)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(BirdTheme.orange)
                        .monospacedDigit()
                    }
                }

                // Visually distinct warm-tinted preview card so message text never resembles a tappable button.
                BirdSurfaceCard(borderColor: BirdTheme.warmHairline, tintFill: BirdTheme.controlSoft.opacity(0.6), padding: 9) {
                    HStack {
                        Text(L("发送内容", "Message"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(BirdTheme.mark)
                        Spacer(minLength: 4)
                        Text(L("\(text.count) 字", "\(text.count) chars"))
                            .font(.caption2)
                            .monospacedDigit()
                            .foregroundStyle(BirdTheme.muted)
                    }
                    Text(text)
                        .font(.body)
                        .foregroundStyle(BirdTheme.accent)
                        .fixedSize(horizontal: false, vertical: true)
                        .privacySensitive()
                }

                if !canSend {
                    BirdStatusPill(
                        text: L("账号或会话已变化，请返回重新选择", "Account or chat changed. Go back."),
                        symbol: "exclamationmark.triangle.fill",
                        color: BirdTheme.orange
                    )
                } else if !store.reachable {
                    BirdStatusPill(
                        text: L("iPhone 暂不可达 · 将先存到待发箱", "iPhone unavailable · saves to outbox"),
                        symbol: "tray.and.arrow.up",
                        color: BirdTheme.orange
                    )
                } else if store.snapshot?.hostOnline != true {
                    BirdStatusPill(
                        text: L("Host 离线 · 将先存到待发箱", "Host offline · saves to outbox"),
                        symbol: "wifi.slash",
                        color: BirdTheme.orange
                    )
                }

                Button(action: send) {
                    Label(
                        offlineOrHostDown ? L("确认并存到待发箱", "Save to outbox") : L("确认发送", "Send message"),
                        systemImage: offlineOrHostDown ? "tray.and.arrow.up.fill" : "paperplane.fill"
                    )
                }
                .buttonStyle(BirdButtonStyle(prominent: true))
                .disabled(!canSend)

                Button(role: .cancel, action: edit) {
                    Label(L("返回修改", "Back to edit"), systemImage: "pencil")
                }
                .buttonStyle(BirdButtonStyle(compact: true))
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 10)
        }
        .modifier(BirdWristPrivacy(message: L("抬腕继续确认", "Raise wrist to review")))
    }
}

struct OutboxView: View {
    @EnvironmentObject var store: WatchStore
    @Environment(\.isLuminanceReduced) private var dimmed

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 9) {
                if store.state.outbox.items.isEmpty {
                    BirdEmptyState(
                        symbol: "tray",
                        title: L("没有待发消息", "Outbox is empty"),
                        detail: L("发送后可在这里查看手机和 Host 的接收状态。", "Delivery receipts for iPhone and Host appear here.")
                    )
                } else {
                    HStack(alignment: .firstTextBaseline) {
                        Text(store.pending > 0
                             ? L("\(store.pending) 条待确认", "\(store.pending) pending")
                             : L("全部已有回执", "All settled"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(store.pending > 0 ? BirdTheme.orange : BirdTheme.green)
                        Spacer(minLength: 4)
                        Text(L("共 \(store.state.outbox.items.count) 条", "\(store.state.outbox.items.count) total"))
                            .font(.caption2)
                            .monospacedDigit()
                            .foregroundStyle(BirdTheme.muted)
                    }
                    .padding(.horizontal, 4)

                    ForEach(store.state.outbox.items.reversed()) { item in
                        outboxCard(item)
                    }
                }
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 10)
        }
        .modifier(BirdWristPrivacy(message: L("抬腕查看待发箱", "Raise wrist for outbox")))
        .navigationTitle(dimmed ? "TaroBird" : L("待发箱", "Outbox"))
        .toolbarTitleDisplayMode(.inline)
    }

    private func outboxCard(_ item: OutboxItem) -> some View {
        let recipient = store.conversations.first(where: { $0.id == item.command.conversationId })
        let border: Color = item.state == .rejected
            ? BirdTheme.red.opacity(0.45)
            : item.state == .delivered
                ? BirdTheme.green.opacity(0.32)
                : item.state == .queued || item.state == .expired
                    ? BirdTheme.orange.opacity(0.38)
                    : BirdTheme.hairline

        return BirdSurfaceCard(borderColor: border, padding: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                HStack(spacing: 4) {
                    Image(systemName: item.state.symbol)
                        .font(.caption2.weight(.semibold))
                    Text(item.state.shortLabel)
                        .font(.caption2.weight(.semibold))
                }
                .foregroundStyle(item.state.color)
                Spacer(minLength: 4)
                Text(item.command.createdAt, style: .time)
                    .font(.caption2)
                    .monospacedDigit()
                    .foregroundStyle(BirdTheme.muted)
            }

            HStack(spacing: 5) {
                if item.command.kind == .answerQuestion {
                    Text(L("提问", "Q&A"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(BirdTheme.controlInk)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(BirdTheme.control, in: Capsule())
                }
                if let recipient {
                    Text(recipient.botName + " · " + recipient.title)
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.mark)
                        .lineLimit(1)
                        .privacySensitive()
                } else {
                    Text(L("原会话已不在同步目录", "Conversation no longer synced"))
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.orange)
                        .lineLimit(1)
                }
            }

            Text(item.command.text)
                .font(.body)
                .foregroundStyle(BirdTheme.accent)
                .lineLimit(4)
                .fixedSize(horizontal: false, vertical: true)
                .privacySensitive()

            Text(item.state.label)
                .font(.caption2)
                .foregroundStyle(item.state == .delivered ? BirdTheme.green : BirdTheme.muted)
                .fixedSize(horizontal: false, vertical: true)

            if item.state == .queued && item.attempts > 0 && item.attempts < 3 {
                Text(L("正在等待手机回执，结果确认前不可取消。", "Waiting for iPhone receipt before cancellation is allowed."))
                    .font(.caption2)
                    .foregroundStyle(BirdTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if item.state == .queued && item.attempts >= 3 {
                Text(L("尚未确认，请先在手机核对；重试沿用同一消息编号。", "Unconfirmed. Check iPhone first; retry keeps the same message ID."))
                    .font(.caption2)
                    .foregroundStyle(BirdTheme.orange)
                    .fixedSize(horizontal: false, vertical: true)
                Button { store.retry(item.id) } label: {
                    Label(L("重试发送", "Retry"), systemImage: "arrow.clockwise")
                }
                .buttonStyle(BirdButtonStyle(prominent: true, compact: true))
            }

            if item.state.terminal || (item.state == .queued && item.attempts == 0) {
                Button(role: item.state.terminal ? nil : .destructive) {
                    store.remove(item.id)
                } label: {
                    Label(
                        item.state.terminal ? L("移除记录", "Remove record") : L("取消待发", "Cancel unsent"),
                        systemImage: item.state.terminal ? "xmark" : "trash"
                    )
                }
                .buttonStyle(BirdButtonStyle(destructive: !item.state.terminal, compact: true))
            }
        }
    }
}

struct SettingsView: View {
    @EnvironmentObject var store: WatchStore
    @State private var clear = false

    private var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—"
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 9) {
                BirdSectionLabel(title: L("连接状态", "Connection"))

                // Calm non-interactive status card clearly distinct from action buttons.
                BirdSurfaceCard(
                    borderColor: store.isConnectionDegraded ? BirdTheme.orange.opacity(0.45) : BirdTheme.hairline,
                    tintFill: store.isConnectionDegraded ? BirdTheme.orangeSoft.opacity(0.5) : nil,
                    padding: 11
                ) {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(store.connectionColor)
                            .frame(width: 7, height: 7)
                            .accessibilityHidden(true)
                        Text(store.connectionLabel)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(store.isConnectionDegraded ? BirdTheme.orange : BirdTheme.accent)
                    }
                    Text(store.hostLabel)
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.mark)
                        .lineLimit(2)
                    Text(L("\(store.conversations.count) 个会话 · \(store.pending) 条待发", "\(store.conversations.count) chats · \(store.pending) pending"))
                        .font(.caption2)
                        .monospacedDigit()
                        .foregroundStyle(BirdTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    if let date = store.snapshot?.generatedAt {
                        HStack(spacing: 4) {
                            Text(L("更新于", "Updated"))
                            Text(date, style: .relative)
                        }
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.muted)
                    }
                }

                Button { store.refresh() } label: {
                    if store.syncing {
                        HStack(spacing: 6) {
                            ProgressView()
                            Text(L("正在同步…", "Syncing…"))
                        }
                    } else {
                        Label(L("立即同步", "Sync now"), systemImage: "arrow.clockwise")
                    }
                }
                .buttonStyle(BirdButtonStyle(prominent: store.isConnectionDegraded))
                .disabled(store.syncing)

                BirdSectionLabel(title: L("隐私", "Privacy"))

                BirdSurfaceCard(padding: 10) {
                    Toggle(
                        L("隐藏速览内容", "Hide previews"),
                        isOn: Binding(get: { store.hidePreview }, set: { store.setPrivacy($0) })
                    )
                    .font(.footnote.weight(.medium))
                    .tint(BirdTheme.control)
                }

                Text(L("默认隐藏首页、列表摘要和表盘计数。抬腕打开会话可阅读，常亮屏始终隐藏敏感正文。", "Hides home/list previews and watch face counts. Open a chat to read; Always On always hides sensitive content."))
                    .font(.caption2)
                    .foregroundStyle(BirdTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 4)

                BirdSectionLabel(title: L("帮助与存储", "Help & storage"))

                NavigationLink { HelpView() } label: {
                    HStack(spacing: 6) {
                        Label(L("连接帮助", "Connection help"), systemImage: "questionmark.circle")
                            .font(.footnote.weight(.semibold))
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(BirdTheme.muted)
                    }
                }
                .buttonStyle(BirdCardButtonStyle())

                Button(role: .destructive) { clear = true } label: {
                    Label(L("清理本机缓存", "Clear local cache"), systemImage: "trash")
                }
                .buttonStyle(BirdButtonStyle(destructive: true, compact: true))

                Text("TaroBird Watch · \(appVersion)")
                    .font(.caption2)
                    .foregroundStyle(BirdTheme.muted)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.top, 4)
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 10)
        }
        .navigationTitle(L("设置", "Settings"))
        .toolbarTitleDisplayMode(.inline)
        .confirmationDialog(
            L("清除缓存和待发记录？已交给手机的消息不会撤回。要停止同步，请在手机关闭 Apple Watch。", "Clear cache and outbox records? Messages already on iPhone are not recalled. Disable Apple Watch on iPhone to stop syncing."),
            isPresented: $clear,
            titleVisibility: .visible
        ) {
            Button(L("清理", "Clear"), role: .destructive) { store.clearLocal() }
        }
    }
}

struct HelpView: View {
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 9) {
                BirdSurfaceCard(padding: 10) {
                    Label(L("先连接，再出发", "Connect, then go"), systemImage: "iphone.and.arrow.forward")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(BirdTheme.accent)
                    Text(L("手表沿用配对 iPhone 的主机连接，无需再次扫描主机二维码或输入密钥。", "Watch uses its paired iPhone's host connection. No second host QR code or key entry is needed."))
                        .font(.footnote)
                        .foregroundStyle(BirdTheme.softBody)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(L("1. 在配对 iPhone 打开 TaroBird。\n2. 确认手机已连上 Host，并开启 Apple Watch 同步。\n3. 回到手表轻点“立即同步”。", "1. Open TaroBird on your paired iPhone.\n2. Connect to your Host and enable Apple Watch sync.\n3. Tap Sync now on your Watch."))
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }

                BirdSurfaceCard(padding: 10) {
                    Label(L("离线与待发箱", "Offline & outbox"), systemImage: "tray.and.arrow.up")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(BirdTheme.accent)
                    Text(L("第一版通过 iPhone 联动。手机不可达时可看缓存、存消息到待发箱，恢复连接后自动尝试；后台同步时机由系统调度。", "This version connects through iPhone. When unavailable, read cached content or save to the outbox; background transfers are scheduled by watchOS."))
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }

                BirdSurfaceCard(padding: 10) {
                    Label(L("语音与确认", "Voice & review"), systemImage: "mic.fill")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(BirdTheme.accent)
                    Text(L("语音输入调用系统听写。若先出现键盘，请点麦克风；识别完成后仍需检查并确认发送，不会自动发出。", "Voice input uses system dictation. If a keyboard appears first, tap its microphone; review and confirm before sending."))
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 12)
        }
        .navigationTitle(L("连接帮助", "Connection help"))
        .toolbarTitleDisplayMode(.inline)
    }
}
