import type { ReactNode } from 'react';

import type { Facts } from './flowFacts';

// The Flow Diagram tab's boxes and lanes (flow.tsx builds them, flowGraph.tsx draws them), and what both read off a lane.

export type FlowNode = {
  id: string;
  title: string;
  kicker: string;
  detail?: ReactNode;
  /** The screen that changes it. */
  to?: string;
  /** Its live number, last 24 hours: "12 calls". */
  stat?: string;
  /** Some of those calls failed. */
  statWarn?: boolean;
  /** muted: something absent or off ("not cached"); warn: worth a look (a revoked key, an inactive connection); self:
   * the API. */
  tone?: 'muted' | 'warn' | 'self';
  /** The heading it's drawn under, within its lane - Who calls has API keys and the rest. */
  group?: string;
  /** In a lane of its own lines (`ownLines`): the boxes of the lane before it that a line comes from - dashed for a
   * copy (a key made from a role). */
  from?: { id: string; copy?: boolean }[];
  /** Said on hover, and in the Inspector. */
  hint?: string;
  /** A word on the lines into it: the cache's time, the database's kind. */
  into?: string;
  /** More about it in the Inspector, in titled lists: what the screens that change it show (flowFacts.ts). */
  facts?: Facts;
};

/** `ownLines`: lines into this lane come only from its boxes' `from`, not from every box of the lane before. */
export type FlowLane = { title: string; nodes: FlowNode[]; ownLines?: boolean };

/** Each lane's key, for its colour (console.css .fg-c-*). */
export function laneKey(title: string) {
  if (title === 'Roles') return 'roles';
  if (title === 'Who calls') return 'callers';
  if (title === 'Ways in') return 'ways';
  if (title === 'What applies') return 'applies';
  if (title === 'The API') return 'api';
  if (title === 'Cache') return 'cache';
  if (title === 'Tables' || title === 'Collections') return 'tables';
  return 'db';
}

/** A lane's count, after its title: how many boxes - for What applies, how many of them are on. */
export function laneCount(lane: FlowLane) {
  const boxes = lane.nodes.filter((n) => !n.id.endsWith(':more'));
  if (lane.title === 'What applies')
    return `${boxes.filter((n) => n.tone !== 'muted').length} of ${boxes.length} on`;
  if (lane.title === 'The API' || lane.title === 'Cache') return null;
  return String(boxes.length);
}
