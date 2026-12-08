import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { resolve } from 'path';
import { z } from 'zod';
import { SVNError } from '../errors/index.js';
import { RevisionSchema, type BaseSVNOptions, type LogOptions, type Revision } from '../types/index.js';
import { buildRevisionArg, executeSVN, toPathArray } from './command-helpers.js';
import { toolResultBytes } from './mcp-result.js';
import { parseInfoXml, parseLogXml, type SVNLogEntry } from './svn-xml.js';

const cursorKey = randomBytes(32);
const revisionNumber = z.number().int().nonnegative().safe();
const querySchema = z.object({
  paths: z.array(z.string()).min(1),
  revisionRange: z.object({ start: RevisionSchema, end: RevisionSchema }).optional(),
  verbose: z.boolean(),
  useMergeHistory: z.boolean(),
  stopOnCopy: z.boolean(),
  incremental: z.boolean(),
  includeRaw: z.boolean(),
});
const snapshotSchema = z.object({
  query: querySchema,
  targets: z.array(z.string()).min(1),
  repositoryTarget: z.string(),
  start: revisionNumber,
  end: revisionNumber,
  detailsDeferred: z.boolean(),
});
const historyCursorSchema = snapshotSchema.extend({
  version: z.literal(1),
  mode: z.literal('history'),
  next: revisionNumber,
});
const pathsCursorSchema = snapshotSchema.extend({
  version: z.literal(1),
  mode: z.literal('paths'),
  revision: revisionNumber,
  offset: revisionNumber,
  digest: z.string(),
});
const cursorSchema = z.discriminatedUnion('mode', [historyCursorSchema, pathsCursorSchema]);

export type LogSnapshot = z.infer<typeof snapshotSchema>;
export type LogCursor = z.infer<typeof historyCursorSchema>;
export type PathsCursor = z.infer<typeof pathsCursorSchema>;

export interface PathsPage {
  offset: number;
  returnedCount: number;
  totalCount: number;
  hasMore: boolean;
  complete: boolean;
  nextCursor: string | null;
}

export interface PagedLogEntry extends SVNLogEntry {
  pathsPage?: PathsPage;
  children?: PagedLogEntry[];
}

export function encodeLogCursor(cursor: LogCursor | PathsCursor): string {
  const payload = Buffer.from(JSON.stringify(cursor)).toString('base64url');
  const signature = createHmac('sha256', cursorKey).update(payload).digest('base64url');
  const token = `${payload}.${signature}`;
  if (token.length > 65536) throw new SVNError('Log query is too large for a continuation cursor; use fewer targets', 1);
  return token;
}

export function decodeLogCursor(token: string): LogCursor | PathsCursor {
  const parts = token.split('.');
  const payload = parts[0] ?? '';
  const signature = Buffer.from(parts[1] ?? '', 'base64url');
  const expected = createHmac('sha256', cursorKey).update(payload).digest();
  if (parts.length !== 2 || signature.toString('base64url') !== parts[1] || signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
    throw new SVNError('Invalid log cursor (tampered, foreign, or server restarted); restart the fixed range query', 1);
  }
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
  } catch {
    throw new SVNError('Invalid log cursor payload', 1);
  }
}

function queryFrom(options: LogOptions): LogSnapshot['query'] {
  const paths = toPathArray(options.paths ?? '.');
  const isUrl = /^[a-z][a-z\d+.-]*:\/\//i.test(paths[0]) || paths[0]?.startsWith('^/');
  return {
    paths: paths.map((target) => isUrl ? target : resolve(target)),
    revisionRange: options.revisionRange,
    verbose: options.verbose ?? false,
    useMergeHistory: options.useMergeHistory ?? false,
    stopOnCopy: options.stopOnCopy ?? false,
    incremental: options.incremental ?? false,
    includeRaw: Boolean(options.includeRaw || options.xml),
  };
}

export function checkCursorRequest(cursor: LogCursor, options: LogOptions, input: unknown): void {
  const provided = input as Record<string, unknown>;
  const query = queryFrom(options);
  for (const key of Object.keys(query) as Array<keyof typeof query>) {
    if ((key in provided || (key === 'includeRaw' && 'xml' in provided)) &&
        JSON.stringify(query[key]) !== JSON.stringify(cursor.query[key])) {
      throw new SVNError(`Log cursor does not match request option: ${key}`, 1);
    }
  }
}

export async function createLogSnapshot(options: LogOptions): Promise<LogSnapshot> {
  const query = queryFrom(options);
  const firstTarget = query.paths[0];
  const lookup = parseInfoXml((await executeSVN('info', ['--xml', '--', firstTarget], options)).stdout)[0];
  if (!lookup?.url || !lookup.repositoryRoot || !Number.isSafeInteger(lookup.revision)) {
    throw new SVNError('Cannot resolve log target and numeric peg revision', 1);
  }
  const headInfo = parseInfoXml((await executeSVN('info', ['--xml', '-r', 'HEAD', '--', lookup.repositoryRoot], options)).stdout)[0];
  if (!headInfo) throw new SVNError('Cannot resolve numeric repository HEAD', 1);
  const firstIsUrl = /^[a-z][a-z\d+.-]*:\/\//i.test(firstTarget) || firstTarget.startsWith('^/');
  if (!firstIsUrl && query.paths.length > 1) {
    throw new SVNError('svn log accepts one working-copy path, or a URL followed by relative paths', 1);
  }
  const targets = [`${lookup.url}@${lookup.revision}`, ...query.paths.slice(1)];
  async function resolveRevision(revision: Revision): Promise<number> {
    if (revision.type === 'number') return revisionNumber.parse(revision.value);
    if (revision.type === 'head') return headInfo.revision;
    if (revision.type === 'date') {
      const info = parseInfoXml((await executeSVN('info', ['--xml', '-r', buildRevisionArg(revision), '--', `${lookup.repositoryRoot}@${headInfo.revision}`], options)).stdout)[0];
      if (!info) throw new SVNError('Cannot resolve date revision', 1);
      return info.revision;
    }
    if (revision.type === 'base') return lookup.revision;
    const committed = lookup.lastChangedRevision;
    if (committed === undefined) throw new SVNError('Cannot resolve committed revision', 1);
    return revision.type === 'prev' ? Math.max(0, committed - 1) : committed;
  }
  const start = query.revisionRange ? await resolveRevision(query.revisionRange.start) : lookup.revision;
  const end = await resolveRevision(query.revisionRange?.end ?? { type: 'number', value: 1 });
  if (start > headInfo.revision || end > headInfo.revision) {
    throw new SVNError('Requested log revision exceeds the fixed HEAD snapshot', 1);
  }
  return { query, targets, repositoryTarget: `${lookup.repositoryRoot}@${headInfo.revision}`, start, end, detailsDeferred: false };
}

export async function readLogEntries(
  snapshot: LogSnapshot,
  start: number,
  end: number,
  limit: number,
  options: BaseSVNOptions,
  verbose = snapshot.query.verbose,
): Promise<{ entries: SVNLogEntry[]; stdout: string; stderr: string }> {
  const args = ['--xml', '-r', `${start}:${end}`, '-l', String(limit)];
  if (verbose) args.push('-v');
  if (snapshot.query.useMergeHistory) args.push('-g');
  if (snapshot.query.stopOnCopy) args.push('--stop-on-copy');
  if (snapshot.query.incremental) args.push('--incremental');
  args.push('--', ...snapshot.targets);
  const result = await executeSVN('log', args, options);
  return { entries: parseLogXml(result.stdout), stdout: result.stdout, stderr: result.stderr };
}

export function pathsDigest(paths: NonNullable<SVNLogEntry['paths']>): string {
  return createHmac('sha256', cursorKey).update(JSON.stringify(paths)).digest('base64url');
}

export function makePathsPage(snapshot: LogSnapshot, entry: SVNLogEntry, offset: number, count: number): PathsPage {
  const paths = entry.paths ?? [];
  const nextOffset = offset + count;
  const hasMore = nextOffset < paths.length;
  return {
    offset,
    returnedCount: count,
    totalCount: paths.length,
    hasMore,
    complete: !hasMore,
    nextCursor: hasMore ? encodeLogCursor({
      ...snapshot, version: 1, mode: 'paths', revision: entry.revision,
      offset: nextOffset, digest: pathsDigest(paths),
    }) : null,
  };
}

export function requireResponseFits(response: unknown, maxBytes: number): void {
  const requiredBytes = toolResultBytes(response);
  if (requiredBytes > maxBytes) {
    throw new SVNError(`SVN_LOG_ITEM_TOO_LARGE: full MCP result needs ${requiredBytes} bytes; maxBytes=${maxBytes}. Increase maxBytes (maximum 1048576). No data was truncated; if above the maximum this item cannot be returned by this bounded tool.`, 1);
  }
}
