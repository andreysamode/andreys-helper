// Plan-usage bars for the session pane header: one equal-width bar per usage
// window, filling left-to-right in Claude terracotta as the window is consumed.
// Hovering a bar reveals which window it is and when it next resets.
//
// The reveal is drawn by us rather than left to `.help()`: AppKit only shows
// tooltips while the application is ACTIVE, and this panel is a non-activating
// accessory that deliberately never activates (App.swift), so a `.help()` string
// would essentially never appear. `.help()` is kept alongside as a no-cost
// fallback for the one case where the app IS active (the orchestrator stage).

import SwiftUI

struct QuotaBarsView: View {
    /// One entry per Claude account in use (`AppModel.quotas`). One entry
    /// renders the single bar row; two or more stack a labelled row per account.
    let accounts: [AccountQuota]

    /// Fixed so the header never changes height between "loading" and loaded.
    static let height: CGFloat = 13
    /// Gap between stacked per-account rows.
    static let rowSpacing: CGFloat = 4
    /// The account label leading each stacked row.
    static let labelWidth: CGFloat = 44

    /// Past this the monitor has missed several polls, so the numbers are dimmed
    /// instead of being presented as current. Three `QuotaMonitor` intervals — one
    /// skipped probe is routine, three in a row means the refresh has stopped.
    static let staleAfter: TimeInterval = 900

    /// A bar under the pointer, and whose row it is in.
    private struct Hovered: Equatable {
        let account: String
        let bar: QuotaBar
    }

    /// The bar under the pointer, if any. Held here rather than per-bar so the
    /// reveal can span the full pane width instead of one narrow bar.
    @State private var hovered: Hovered?

    var body: some View {
        // A snapshot only goes stale through the passage of time, which SwiftUI
        // has no reason to re-render for on its own; the timeline supplies the
        // tick. Coarse on purpose — the threshold is 15 minutes.
        TimelineView(.periodic(from: Date(), by: 60)) { context in
            Group {
                if accounts.count > 1 {
                    stacked(now: context.date)
                } else {
                    row(now: context.date)
                }
            }
        }
    }

    private static func age(of snapshot: QuotaSnapshot?, now: Date) -> TimeInterval? {
        snapshot.map { now.timeIntervalSince($0.fetchedAt) }
    }

    /// One account: the bars alone, full captions — the pane as it was before
    /// accounts existed.
    private func row(now: Date) -> some View {
        let account = accounts.first
        let age = Self.age(of: account?.snapshot, now: now)
        let stale = (age ?? 0) > Self.staleAfter

        return bars(account, compact: false)
            .frame(height: Self.height)
            // Dimmed rather than hidden: the last known percent is still the best
            // information there is, it just must not read as current.
            .opacity(stale ? 0.45 : 1)
            // Floats over the pane below instead of being inserted into the column,
            // so revealing it never moves the header or the session list.
            .overlay(alignment: .topLeading) {
                if let hovered {
                    ResetCallout(bar: hovered.bar, email: nil, age: age, stale: stale)
                        .offset(y: Self.height + 4)
                        .allowsHitTesting(false) // must not steal the hover it reports
                        .transition(.opacity)
                }
            }
            .animation(.easeOut(duration: 0.12), value: hovered)
    }

    /// Two or more accounts: a row each, led by the account's label. The label
    /// takes width from the bars, so their captions go compact (`cur 38`).
    private func stacked(now: Date) -> some View {
        let labels = AccountLabel.labels(for: accounts)
        let hoveredAccount = accounts.first { $0.id == hovered?.account }
        let hoveredAge = Self.age(of: hoveredAccount?.snapshot, now: now)
        let count = CGFloat(accounts.count)
        let stackHeight = count * Self.height + (count - 1) * Self.rowSpacing

        return VStack(alignment: .leading, spacing: Self.rowSpacing) {
            ForEach(Array(accounts.enumerated()), id: \.element.id) { index, account in
                let age = Self.age(of: account.snapshot, now: now)
                HStack(spacing: 5) {
                    Text(labels[index])
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(width: Self.labelWidth, alignment: .leading)
                    bars(account, compact: true)
                }
                .frame(height: Self.height)
                // Per row: each account is probed on its own, so one can stall
                // while the others stay current.
                .opacity((age ?? 0) > Self.staleAfter ? 0.45 : 1)
            }
        }
        .overlay(alignment: .topLeading) {
            if let hovered, let hoveredAccount {
                ResetCallout(
                    bar: hovered.bar,
                    email: hoveredAccount.email.isEmpty
                        ? hoveredAccount.fallbackName : hoveredAccount.email,
                    age: hoveredAge,
                    stale: (hoveredAge ?? 0) > Self.staleAfter)
                    .offset(y: stackHeight + 4)
                    .allowsHitTesting(false) // must not steal the hover it reports
                    .transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.12), value: hovered)
    }

    /// One account's bars, or the loading placeholder until its first probe.
    private func bars(_ account: AccountQuota?, compact: Bool) -> some View {
        HStack(spacing: 5) {
            if let account, let bars = account.snapshot?.bars, !bars.isEmpty {
                ForEach(bars) { bar in
                    QuotaBarView(bar: bar, compact: compact) { inside in
                        // Moving between adjacent bars can deliver B's enter
                        // before A's exit, so an exit only clears the state when
                        // it belongs to the bar still showing.
                        let entry = Hovered(account: account.id, bar: bar)
                        if inside {
                            hovered = entry
                        } else if hovered?.account == entry.account, hovered?.bar.id == bar.id {
                            hovered = nil
                        }
                    }
                }
            } else {
                // No snapshot yet (first probe takes a moment) or none applies.
                Text("usage …")
                    .font(.system(size: 8))
                    .foregroundColor(.secondary)
                Spacer(minLength: 0)
            }
        }
    }
}

/// The short name each stacked header row is labelled with.
enum AccountLabel {
    /// The email's local part ("andrey" for andrey@aligned.team), or the
    /// account's fallback name when the email isn't known yet. Accounts that
    /// would share a label get the shortest domain prefix that tells them apart
    /// ("andrey@a" / "andrey@g").
    static func labels(for accounts: [AccountQuota]) -> [String] {
        labels(for: accounts.map { ($0.email, $0.fallbackName) })
    }

    static func labels(for accounts: [(email: String, fallback: String)]) -> [String] {
        let parts: [(local: String, domain: String?)] = accounts.map { account in
            guard let at = account.email.firstIndex(of: "@"),
                  at != account.email.startIndex
            else { return (account.email.isEmpty ? account.fallback : account.email, nil) }
            return (String(account.email[..<at]),
                    String(account.email[account.email.index(after: at)...]))
        }
        let clashes = Dictionary(grouping: parts.indices) { parts[$0].local.lowercased() }
        var labels = parts.map(\.local)
        for group in clashes.values where group.count > 1 {
            let domains = group.map { parts[$0].domain ?? "" }
            let longest = domains.map(\.count).max() ?? 0
            // Shortest prefix that makes the group's domains distinct; identical
            // domains (one login in two config dirs) can't be told apart, so
            // those stop at the whole domain.
            let length = (1...max(1, longest)).first { n in
                Set(domains.map { $0.prefix(n).lowercased() }).count == domains.count
            } ?? longest
            for (i, domain) in zip(group, domains) where !domain.isEmpty {
                labels[i] += "@" + domain.prefix(length)
            }
        }
        return labels
    }
}

/// The hover reveal: which window the bar is, and when it rolls over.
private struct ResetCallout: View {
    let bar: QuotaBar
    /// The account the bar belongs to, named first when several are in use;
    /// nil with a single account.
    let email: String?
    /// How old the snapshot these numbers came from is; nil when there is none.
    let age: TimeInterval?
    /// Whether that age has crossed `QuotaBarsView.staleAfter`.
    let stale: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            if let email {
                Text(email)
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundColor(.primary)
            }
            Text(bar.title)
                .font(.system(size: 9, weight: .semibold))
                .foregroundColor(.primary)
            Text(resetLine)
                .font(.system(size: 9))
                .foregroundColor(.secondary)
            // Says how current the number is. Without it a wedged probe is
            // indistinguishable from genuinely flat usage.
            if let age {
                Text(stale ? "measured \(Self.ago(age)) ago · refresh stalled"
                           : "measured \(Self.ago(age)) ago")
                    .font(.system(size: 9))
                    .foregroundColor(stale ? Theme.terracotta : .secondary.opacity(0.7))
            }
        }
        .calloutBox()
    }

    /// "resets Mon Jul 27, 11:10 AM · in 2h 58m", or why there's no reset yet.
    private var resetLine: String {
        guard let resets = bar.resetsAt else {
            // A scoped window has no reset time until it is first used.
            return "\(bar.percent)% used · window not started"
        }
        var line = "resets \(Self.resetFormatter.string(from: resets))"
        if let countdown = Self.countdown(to: resets) { line += " · \(countdown)" }
        return line
    }

    private static let resetFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "EEE MMM d, h:mm a" // local time — the user's own clock
        return f
    }()

    /// "40s" / "4m" / "1h 47m" — coarse on purpose, since the probe only runs on a
    /// 5-minute timer.
    private static func ago(_ seconds: TimeInterval) -> String {
        let secs = max(0, Int(seconds))
        if secs < 60 { return "\(secs)s" }
        if secs < 3600 { return "\(secs / 60)m" }
        let hours = secs / 3600, minutes = (secs % 3600) / 60
        if hours < 24 { return "\(hours)h \(minutes)m" }
        return "\(hours / 24)d \(hours % 24)h"
    }

    private static func countdown(to date: Date) -> String? {
        let secs = Int(date.timeIntervalSinceNow)
        guard secs > 0 else { return nil }
        if secs < 3600 { return "in \(secs / 60)m" }
        let hours = secs / 3600, minutes = (secs % 3600) / 60
        if hours < 24 { return "in \(hours)h \(minutes)m" }
        return "in \(hours / 24)d \(hours % 24)h"
    }
}

extension View {
    /// The pane's hover-callout look: one-line content on a cream card with a
    /// faint terracotta edge. Shared by the usage bars and the account avatars.
    func calloutBox() -> some View {
        self
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 6)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: 5)
                    .fill(Theme.boxActiveFill)
                    .shadow(color: .black.opacity(0.18), radius: 4, y: 2))
            .overlay(
                RoundedRectangle(cornerRadius: 5)
                    .stroke(Theme.terracotta.opacity(0.45), lineWidth: 1))
    }
}

private struct QuotaBarView: View {
    let bar: QuotaBar
    /// `cur 38` instead of `cur: 38%`, for rows that share width with a label.
    let compact: Bool
    let onHoverChange: (Bool) -> Void

    private var fraction: CGFloat { CGFloat(bar.percent) / 100 }

    var body: some View {
        ZStack {
            Rectangle().fill(Theme.boxFill)
            // Left-anchored consumed portion. A bare Color is fully flexible, so
            // fixing its width leaves it spanning the bar's height.
            GeometryReader { geo in
                Theme.terracotta.opacity(0.85)
                    .frame(width: max(0, geo.size.width * fraction))
            }
            Text(compact ? "\(bar.label) \(bar.percent)" : "\(bar.label): \(bar.percent)%")
                .font(.system(size: 8, weight: .medium))
                .foregroundColor(.primary.opacity(0.85))
                .lineLimit(1)
                .fixedSize()
        }
        .frame(maxWidth: .infinity)
        .frame(height: QuotaBarsView.height)
        // Clip before stroking so the fill stays inside the rounded ends and the
        // 1px outline isn't clipped away with it.
        .clipShape(RoundedRectangle(cornerRadius: 3))
        .overlay(RoundedRectangle(cornerRadius: 3).stroke(Theme.boxBorder, lineWidth: 1))
        // The shape only paints where it's filled; make the whole rect hoverable.
        .contentShape(Rectangle())
        .onHover(perform: onHoverChange)
        .help(helpText)
    }

    private var helpText: String {
        "\(bar.title) · \(bar.percent)% used"
    }
}
