/*
 * Vencord, a Discord client mod
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { showNotification } from "@api/Notifications";
import { definePluginSettings } from "@api/Settings";
import ErrorBoundary from "@components/ErrorBoundary";
import { Devs } from "@utils/constants";
import { classNameFactory } from "@utils/css";
import definePlugin, { OptionType } from "@utils/types";
import { findComponentByCodeLazy, findStoreLazy } from "@webpack";
import { ChannelStore, createRoot, NavigationRouter, React, RelationshipStore, TypingStore, UserGuildSettingsStore, UserStore, useStateFromStores } from "@webpack/common";

const cl = classNameFactory("vc-home-typing-");

const ThreeDots = findComponentByCodeLazy("Math.min(1,Math.max(", "dotRadius:");
const PrivateChannelSortStore = findStoreLazy("PrivateChannelSortStore") as { getPrivateChannelIds: () => string[]; };
const TYPING_INDICATOR_TIMEOUT_MS = 10_000;
const TYPING_NOTIFICATION_COOLDOWN_MS = 20_000;

const settings = definePluginSettings({
    toastNotifications: {
        type: OptionType.BOOLEAN,
        description: "Show a logged Vencord notification while someone is typing in your DMs",
        default: false
    }
});

const activeTypingTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
const typingNotificationCooldowns = new Map<string, number>();
const typingStateListeners = new Set<() => void>();

let homeButtonObserver: MutationObserver | null = null;
let homeIndicatorElement: HTMLDivElement | null = null;
let homeIndicatorRoot: ReturnType<typeof createRoot> | null = null;
let homeButtonElement: HTMLElement | null = null;
let oldHomeButtonPosition = "";
const hiddenHomeButtonChildren = new Map<HTMLElement, string>();

function emitTypingStateChange() {
    for (const listener of typingStateListeners) listener();

    updateHomeButtonIndicator();
}

function getTypingStateKey(channelId: string, userId: string) {
    return `${channelId}:${userId}`;
}

function getCurrentUserId() {
    return UserStore.getCurrentUser()?.id;
}

function isPrivateChannel(channelId: string) {
    return PrivateChannelSortStore.getPrivateChannelIds().includes(channelId);
}

function isMutedChannel(channelId: string) {
    const channel = ChannelStore.getChannel(channelId);
    if (!channel) return false;
    const rawChannel = channel as any;
    const userGuildSettingsStore = UserGuildSettingsStore as any;

    if (rawChannel.isMuted?.()) return true;
    if (userGuildSettingsStore?.getMutedChannels?.(channel.guild_id)?.includes?.(channelId)) return true;

    if (channel.guild_id) {
        if (userGuildSettingsStore?.isMuted?.(channel.guild_id)) return true;
        if (userGuildSettingsStore?.isChannelMuted?.(channel.guild_id, channelId)) return true;
        if (userGuildSettingsStore?.isCategoryMuted?.(channel.guild_id, channelId)) return true;
    }

    return false;
}

function getTypingUserIds(channelId: string) {
    const currentUserId = getCurrentUserId();
    if (!currentUserId) return [];

    return Object.keys(TypingStore.getTypingUsers(channelId) ?? {})
        .filter(userId => userId !== currentUserId);
}

function hasPrivateChannelTyping() {
    return PrivateChannelSortStore.getPrivateChannelIds()
        .some(channelId => getTypingUserIds(channelId).length > 0);
}

function hasTrackedPrivateChannelTyping() {
    for (const key of activeTypingTimeouts.keys()) {
        const [channelId] = key.split(":");
        if (isPrivateChannel(channelId)) return true;
    }

    return false;
}

function useHasPrivateChannelTyping() {
    const storeIsTyping = useStateFromStores([TypingStore], hasPrivateChannelTyping);
    const [trackedIsTyping, setTrackedIsTyping] = React.useState(hasTrackedPrivateChannelTyping);

    React.useEffect(() => {
        const listener = () => setTrackedIsTyping(hasTrackedPrivateChannelTyping());
        typingStateListeners.add(listener);

        return () => void typingStateListeners.delete(listener);
    }, []);

    return storeIsTyping || trackedIsTyping;
}

function TypingIcon() {
    return <ThreeDots className={cl("dots")} dotRadius={3} themed={true} />;
}

function HomeButtonIcon({ fallback }: { fallback: React.ReactNode; }) {
    const isTyping = useHasPrivateChannelTyping();
    return isTyping ? <TypingIcon /> : fallback;
}

function getUserName(userId: string) {
    const user = UserStore.getUser(userId);
    return RelationshipStore.getNickname(userId) ?? user?.globalName ?? user?.username ?? "Someone";
}

function getUserLabel(userId: string) {
    const user = UserStore.getUser(userId);
    const displayName = getUserName(userId);

    return user?.username ? `${displayName} (${user.username})` : displayName;
}

function getDmLocation(channelId: string) {
    const channel = ChannelStore.getChannel(channelId);

    if (channel?.type === 3) return channel.name || "Group DM";

    return "DMs";
}

function getAvatarUrl(userId: string) {
    const user = UserStore.getUser(userId);
    return user?.avatar ? `https://cdn.discordapp.com/avatars/${userId}/${user.avatar}.png?size=64` : undefined;
}

function getPingTitle() {
    const currentUser = UserStore.getCurrentUser();
    return currentUser?.username ? `@${currentUser.username}` : "HomeTyping";
}

function jumpToChannel(channelId: string) {
    const channel = ChannelStore.getChannel(channelId);
    NavigationRouter.transitionTo(`/channels/${channel?.guild_id ?? "@me"}/${channelId}`);
}

function trackTyping(channelId: string, userId: string) {
    if (!isPrivateChannel(channelId) || userId === getCurrentUserId()) return;

    const key = getTypingStateKey(channelId, userId);
    const oldTimeout = activeTypingTimeouts.get(key);
    if (oldTimeout) clearTimeout(oldTimeout);

    activeTypingTimeouts.set(key, setTimeout(() => {
        activeTypingTimeouts.delete(key);
        emitTypingStateChange();
    }, TYPING_INDICATOR_TIMEOUT_MS));
    emitTypingStateChange();
}

function clearTyping(channelId: string, userId: string) {
    const key = getTypingStateKey(channelId, userId);
    const timeout = activeTypingTimeouts.get(key);
    if (!timeout) return;

    clearTimeout(timeout);
    activeTypingTimeouts.delete(key);
    emitTypingStateChange();
}

function maybeShowTypingNotifications(channelId: string, userId: string) {
    if (!settings.store.toastNotifications) return;
    if (!isPrivateChannel(channelId)) return;
    if (isMutedChannel(channelId)) return;
    if (userId === getCurrentUserId()) return;

    const key = getTypingStateKey(channelId, userId);
    const now = Date.now();
    const cooldownExpiry = typingNotificationCooldowns.get(key);
    if (cooldownExpiry && now < cooldownExpiry) return;

    typingNotificationCooldowns.set(key, now + TYPING_NOTIFICATION_COOLDOWN_MS);
    showNotification({
        title: `${getPingTitle()} · ${getUserLabel(userId)} is typing`,
        body: getDmLocation(channelId),
        icon: getAvatarUrl(userId),
        color: "var(--brand-500)",
        onClick: () => jumpToChannel(channelId)
    });
}

function clearTypingState() {
    for (const timeout of activeTypingTimeouts.values()) clearTimeout(timeout);

    activeTypingTimeouts.clear();
    typingNotificationCooldowns.clear();
    emitTypingStateChange();
}

function getHomeButtonElement() {
    const homeListItem = document.querySelector<HTMLElement>('[data-list-item-id="guildsnav___home"]');
    if (homeListItem) return homeListItem;

    const homeLink = document.querySelector<HTMLElement>('a[href="/channels/@me"]');
    return homeLink?.closest<HTMLElement>("[data-list-item-id], [role='treeitem'], li, div") ?? null;
}

function restoreHomeButtonChildren() {
    for (const [child, visibility] of hiddenHomeButtonChildren) {
        child.style.visibility = visibility;
    }

    hiddenHomeButtonChildren.clear();

    if (homeButtonElement) homeButtonElement.style.position = oldHomeButtonPosition;
}

function updateHomeButtonIndicator() {
    const isTyping = hasPrivateChannelTyping() || hasTrackedPrivateChannelTyping();
    const element = getHomeButtonElement();

    if (!element || !isTyping) {
        restoreHomeButtonChildren();
        homeIndicatorRoot?.unmount();
        homeIndicatorElement?.remove();
        homeIndicatorElement = null;
        homeIndicatorRoot = null;
        homeButtonElement = null;
        return;
    }

    if (element !== homeButtonElement) {
        restoreHomeButtonChildren();
        homeIndicatorRoot?.unmount();
        homeIndicatorElement?.remove();

        homeButtonElement = element;
        oldHomeButtonPosition = element.style.position;
        element.style.position = "relative";
        homeIndicatorElement = document.createElement("div");
        homeIndicatorElement.className = cl("dom-indicator");
        Object.assign(homeIndicatorElement.style, {
            alignItems: "center",
            display: "flex",
            inset: "0",
            justifyContent: "center",
            pointerEvents: "none",
            position: "absolute",
            zIndex: "2"
        });
        element.append(homeIndicatorElement);
        homeIndicatorRoot = createRoot(homeIndicatorElement);
    }

    for (const child of Array.from(element.children)) {
        if (child === homeIndicatorElement || !(child instanceof HTMLElement) || hiddenHomeButtonChildren.has(child)) continue;

        hiddenHomeButtonChildren.set(child, child.style.visibility);
        child.style.visibility = "hidden";
    }

    homeIndicatorRoot?.render(<TypingIcon />);
}

function startHomeButtonObserver() {
    updateHomeButtonIndicator();

    homeButtonObserver = new MutationObserver(updateHomeButtonIndicator);
    homeButtonObserver.observe(document.body, { childList: true, subtree: true });
}

function stopHomeButtonObserver() {
    homeButtonObserver?.disconnect();
    homeButtonObserver = null;
    restoreHomeButtonChildren();
    homeIndicatorRoot?.unmount();
    homeIndicatorElement?.remove();
    homeIndicatorElement = null;
    homeIndicatorRoot = null;
    homeButtonElement = null;
}

export default definePlugin({
    name: "HomeTyping",
    description: "Changes the home button to a typing indicator if someone in your dms is typing",
    tags: ["Chat"],
    authors: [Devs.Samwich],
    settings,
    HomeButtonIcon: (fallback: React.ReactNode) => (
        <ErrorBoundary noop>
            <HomeButtonIcon fallback={fallback} />
        </ErrorBoundary>
    ),
    patches: [
        {
            find: "#{intl::DISCODO_DISABLED}",
            replacement: {
                match: /(\(0,\i.jsx\)\(\i.\i,{}\))/,
                replace: "$self.HomeButtonIcon($1)"
            }
        }
    ],
    flux: {
        TYPING_START(event: any) {
            const channelId = event?.channelId ?? event?.channel_id ?? event?.channel?.id;
            const typingUserId = event?.userId ?? event?.user_id ?? event?.user?.id ?? event?.actor?.id;
            if (!channelId || !typingUserId) return;

            trackTyping(channelId, typingUserId);
            maybeShowTypingNotifications(channelId, typingUserId);
        },
        MESSAGE_CREATE(event: any) {
            const message = event?.message ?? event;
            const channelId = message?.channel_id ?? message?.channelId ?? event?.channelId ?? event?.channel_id;
            const authorId = message?.author?.id ?? message?.authorId ?? event?.author?.id ?? event?.userId;
            if (!channelId || !authorId) return;

            clearTyping(channelId, authorId);
        }
    },
    start() {
        startHomeButtonObserver();
    },
    stop() {
        stopHomeButtonObserver();
        clearTypingState();
    }
});
