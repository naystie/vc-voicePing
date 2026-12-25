/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Nays
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { findStoreLazy } from "@webpack";
import { RTCConnectionStore, UserStore } from "@webpack/common";

const RTCDebugStore = findStoreLazy("RTCDebugStore");

const HISTORY = 600;
const WINDOW = 10_000;

export interface Point {
    time: number;
    value: number;
}

interface Sample {
    time: number;
    good: number;
    bad: number;
}

export interface Peer {
    id: string;
    ping?: number;
    pings: Point[];
    loss?: number;
    choppy?: number;
    jitter?: number;
    delay?: number;
}

export interface Snapshot {
    connected: boolean;
    lossIn?: number;
    peers: Map<string, Peer>;
}

const empty = (): Snapshot => ({ connected: false, peers: new Map() });

let snapshot = empty();
const listeners = new Set<() => void>();

const windows = new Map<string, Sample[]>();
const histories = new Map<string, Point[]>();
let touched = new Set<string>();

export const getSnapshot = () => snapshot;

export function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}

function publish(next: Snapshot) {
    snapshot = next;
    listeners.forEach(listener => listener());
}

export function reset() {
    windows.clear();
    histories.clear();
    if (snapshot.connected) publish(empty());
}

// counters restart with a new connection, so start over when the good one goes down
function recent(key: string, now: number, good = 0, bad = 0) {
    touched.add(key);

    let ring = windows.get(key);
    if (!ring || good < ring.at(-1)!.good) windows.set(key, ring = []);

    ring.push({ time: now, good, bad });
    while (ring.length > 2 && now - ring[1].time >= WINDOW) ring.shift();

    // a late packet takes its loss back
    return { good: good - ring[0].good, bad: Math.max(0, bad - ring[0].bad) };
}

function history(key: string, value: number | undefined, now: number) {
    touched.add(key);

    let points = histories.get(key);
    if (!points) histories.set(key, points = []);
    if (value == null) return points;

    points.push({ time: now, value });
    if (points.length > HISTORY) points.shift();
    return points;
}

const percent = (good: number, bad: number, min: number) => good + bad >= min ? bad / (good + bad) * 100 : undefined;

// half a second of audio or less says nothing
const lossRate = (good: number, bad: number) => percent(good, bad, 25);

function readPeer(id: string, audio: any, ping: number | undefined, heard: { good: number; bad: number; }, now: number): Peer {
    const peer: Peer = {
        id,
        ping: ping == null ? undefined : Math.round(ping),
        pings: history(id, ping, now)
    };

    if (!audio) return peer;

    const packets = recent(`loss:${id}`, now, audio.packetsReceived, audio.packetsLost);
    heard.good += packets.good;
    heard.bad += packets.bad;
    peer.loss = lossRate(packets.good, packets.bad);

    const frames = recent(`choppy:${id}`, now, audio.decodingNormal, audio.decodingPLC);
    peer.choppy = percent(frames.good, frames.bad, 50);
    peer.jitter = audio.jitter;
    peer.delay = audio.delayEstimate;

    return peer;
}

export function update(connections: { context: string; stats: any; }[]) {
    const stats = connections.find(connection => connection.context === "default")?.stats;
    if (!stats) return reset();

    const now = Date.now();
    const me = UserStore.getCurrentUser().id;
    const inbound: Record<string, any[]> = stats.rtp?.inbound ?? {};
    const rtts = new Map<string, number>();
    for (const report of stats.transport?.receiverReports ?? []) {
        // people watching your camera have a second report without a ping, 0 means not measured yet
        if (report.rtt) rtts.set(report.id, report.rtt);
    }

    touched = new Set();
    const heard = { good: 0, bad: 0 };
    const next: Snapshot = { connected: true, peers: new Map() };

    for (const id of new Set([me, ...rtts.keys(), ...Object.keys(inbound)])) {
        const audio = inbound[id]?.find(stream => stream.type === "audio");
        next.peers.set(id, readPeer(id, audio, id === me ? RTCConnectionStore.getLastPing() : rtts.get(id), heard, now));
    }

    next.lossIn = lossRate(heard.good, heard.bad);
    next.peers.get(me)!.loss = RTCConnectionStore.getOutboundLossRate() ?? undefined;

    for (const key of windows.keys()) if (!touched.has(key)) windows.delete(key);
    for (const key of histories.keys()) if (!touched.has(key)) histories.delete(key);

    publish(next);
}

// discord keeps your last 10 minutes of ping, so your graph isn't empty after a restart
export function seed() {
    const pings = RTCDebugStore.getAllStats("default")[0]?.transport?.ping;
    if (Array.isArray(pings)) histories.set(UserStore.getCurrentUser().id, pings.slice(-HISTORY));
}
