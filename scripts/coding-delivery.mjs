// Read-only adapters for the Factory observer. Keep message content on its source host.
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const id = z.string().trim().min(1);
const prUrl = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/;
const manifestSchema = z.object({
  start: z.iso.datetime({ offset: true }),
  end: z.iso.datetime({ offset: true }),
  coverage: z.enum(["complete", "partial"]),
  transcript: id,
  sessions: z.array(z.object({
    conversationId: id,
    pullRequests: z.array(z.string().regex(prUrl)),
  }).strict()).min(1),
}).strict();

function githubPull(url) {
  const [, owner, repo, number] = prUrl.exec(url);
  const result = execFileSync("gh", ["api", "--hostname", "github.com",
    `repos/${owner}/${repo}/pulls/${number}`, "--jq",
    "{url:.html_url, base:.base.ref, merged:.merged, mergedAt:.merged_at, sha:.merge_commit_sha}"],
  { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] });
  return JSON.parse(result);
}

const forgeRecord = z.object({
  url: z.string().regex(prUrl), base: id, merged: z.boolean(),
  mergedAt: z.iso.datetime({ offset: true }).nullable(),
  sha: z.string().regex(/^[a-f0-9]{40}$/).nullable(),
});

export async function readCodingDelivery(file, readPull = githubPull, now = Date.now()) {
  const manifest = manifestSchema.parse(JSON.parse(await readFile(file, "utf8")));
  const start = Date.parse(manifest.start);
  const end = Date.parse(manifest.end);
  if (start >= end || end > now) throw Error("Require a closed observation window with start before end");
  const raw = JSON.parse(await readFile(resolve(dirname(file), manifest.transcript), "utf8"));
  const sessions = new Map(manifest.sessions.map(session => [session.conversationId, session]));
  if (sessions.size !== manifest.sessions.length) throw Error("Duplicate coding session in cohort");
  const seen = new Set();
  const firstMessageByPull = new Map();
  const messageTimes = new Map();
  for (const conversation of Array.isArray(raw) ? raw : [raw]) {
    const session = sessions.get(conversation?.id);
    if (!session) continue;
    if (seen.has(conversation.id)) throw Error("Duplicate conversation in transcript");
    seen.add(conversation.id);
    if (!conversation.mapping || typeof conversation.mapping !== "object" || Array.isArray(conversation.mapping)) {
      throw Error("Missing conversation message mapping");
    }
    let first = Infinity;
    for (const node of Object.values(conversation.mapping)) {
      const message = node.message;
      if (message == null) continue; // ChatGPT exports contain structural root nodes.
      if (typeof message.author?.role !== "string") throw Error("Missing message author role");
      if (message.author.role !== "user" || message.metadata?.is_visually_hidden_from_conversation ||
          message.content?.content_type === "user_editable_context") continue;
      if (!Number.isFinite(message.create_time) || typeof message.id !== "string" || !message.id.trim()) {
        throw Error("A user message lacks a stable identity or timestamp");
      }
      const time = message.create_time * 1000;
      if (messageTimes.has(message.id) && messageTimes.get(message.id) !== time) {
        throw Error("Conflicting timestamps for the same user message");
      }
      messageTimes.set(message.id, time);
      first = Math.min(first, time);
    }
    for (const url of session.pullRequests) {
      const key = url.toLowerCase();
      firstMessageByPull.set(key, Math.min(first, firstMessageByPull.get(key) ?? Infinity));
    }
  }
  if (seen.size !== sessions.size) throw Error("A registered session is missing from the transcript");
  const mergedPullRequests = [];
  for (const [url, firstMessage] of firstMessageByPull) {
    const pull = forgeRecord.parse(await readPull(url));
    if (pull.url.toLowerCase() !== url || pull.merged !== (pull.mergedAt !== null) || (pull.merged && !pull.sha)) {
      throw Error("Inconsistent GitHub pull request readback");
    }
    const time = Date.parse(pull.mergedAt);
    if (pull.merged && pull.base === "main" && time >= start && time < end && time >= firstMessage) {
      mergedPullRequests.push({ url, mergedAt: pull.mergedAt, sha: pull.sha });
    }
  }
  const humanMessages = [...messageTimes.values()].filter(time => time >= start && time < end).length;
  return { start: manifest.start, end: manifest.end, coverage: manifest.coverage,
    sessions: seen.size, humanMessages, mergedPullRequests };
}
