import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { LogOptionsSchema, type LogOptions } from '../../types/index.js';
import { SVNError } from '../../errors/index.js';
import {
  checkCursorRequest, createLogSnapshot, decodeLogCursor, encodeLogCursor,
  makePathsPage, readLogEntries, requireResponseFits,
  type LogSnapshot, type PagedLogEntry,
} from '../../utils/log-pagination.js';
import { toolResultBytes } from '../../utils/mcp-result.js';
import type { SVNLogEntry } from '../../utils/svn-xml.js';

export const logTool: Tool = {
  name: 'svn_log',
  description: 'Read fixed numeric revision ranges in bounded pages; continue nextCursor and any pathsPage.nextCursor',
  inputSchema: {
    type: 'object',
    properties: {
      cursor: { type: 'string', description: 'Opaque nextCursor from the previous page' },
      maxBytes: { type: 'integer', minimum: 4096, maximum: 1048576, default: 65536 },
      pathLimit: { type: 'integer', minimum: 1, maximum: 1000, default: 100 },
      includeRaw: {
        type: 'boolean',
        description: 'Include raw XML stdout in addition to structured entries; omitted by default',
      },
      paths: {
        oneOf: [
          { type: 'string' },
          { type: 'array', items: { type: 'string' } },
        ],
        description: 'Paths to show log for',
      },
      revisionRange: {
        type: 'object',
        description: 'Revision range to show log for; both start and end are required',
        required: ['start', 'end'],
        properties: {
          start: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['number', 'head', 'base', 'committed', 'prev', 'date'] },
              value: { type: ['number', 'string'] },
            },
          },
          end: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['number', 'head', 'base', 'committed', 'prev', 'date'] },
              value: { type: ['number', 'string'] },
            },
          },
        },
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 1000,
        default: 30,
        description: 'Maximum number of log entries to show; defaults to 30',
      },
      verbose: {
        type: 'boolean',
        description: 'Print affected paths',
      },
      useMergeHistory: {
        type: 'boolean',
        description: 'Include merge history in log',
      },
      stopOnCopy: {
        type: 'boolean',
        description: 'Do not cross copies while traversing history',
      },
      incremental: {
        type: 'boolean',
        description: 'Print output in incremental format',
      },
      xml: {
        type: 'boolean',
        description: 'Include raw XML stdout; alias for includeRaw',
      },
      username: { type: 'string' },
      password: { type: 'string' },
      noAuthCache: { type: 'boolean' },
      nonInteractive: { type: 'boolean' },
      trustServerCert: { type: 'boolean' },
    },
  },
};

/** Read one page; continuations retain the original query and pinned peg revision. */
export async function handleLog(args: unknown): Promise<unknown> {
  const options: LogOptions = LogOptionsSchema.parse(args);
  const cursor = options.cursor ? decodeLogCursor(options.cursor) : undefined;
  if (cursor && cursor.mode !== 'history') throw new SVNError('Use svn_log_paths for a changed-path cursor', 1);
  if (cursor) checkCursorRequest(cursor, options, args);
  const snapshot: LogSnapshot = cursor ?? await createLogSnapshot(options);
  const from = cursor?.next ?? snapshot.start;
  const read = await readLogEntries(snapshot, from, snapshot.end, options.limit + 1, options);
  const available = read.entries.slice(0, options.limit);
  const entries: PagedLogEntry[] = [];
  const direction = snapshot.start <= snapshot.end ? 1 : -1;
  function project(entry: SVNLogEntry): PagedLogEntry {
    const projected: PagedLogEntry = { ...entry };
    if (entry.paths) {
      const count = Math.min(entry.paths.length, options.pathLimit);
      projected.paths = entry.paths.slice(0, count);
      projected.pathsPage = makePathsPage(snapshot, entry, 0, count);
    }
    if (entry.children) projected.children = entry.children.map(project);
    return projected;
  }
  function detailsComplete(entry: PagedLogEntry): boolean {
    return entry.pathsPage?.complete !== false && (entry.children ?? []).every(detailsComplete);
  }
  function shrinkPaths(projected: PagedLogEntry, original: SVNLogEntry): boolean {
    let shrunk = false;
    if (projected.paths?.length) {
      const count = Math.floor(projected.paths.length / 2);
      projected.paths = original.paths?.slice(0, count);
      projected.pathsPage = makePathsPage(snapshot, original, 0, count);
      shrunk = true;
    }
    for (const [index, child] of (projected.children ?? []).entries()) {
      shrunk = shrinkPaths(child, original.children![index]) || shrunk;
    }
    return shrunk;
  }
  function response(): Record<string, unknown> {
    const hasMore = read.entries.length > entries.length;
    const pageComplete = entries.every(detailsComplete);
    return {
      success: true,
      entries,
      range: { start: snapshot.start, end: snapshot.end, inclusive: true, order: direction === 1 ? 'ascending' : 'descending' },
      returnedCount: entries.length,
      limit: options.limit,
      maxBytes: options.maxBytes,
      hasMore,
      rangeExhausted: !hasMore,
      pageComplete,
      detailsDeferred: snapshot.detailsDeferred || !pageComplete,
      complete: !hasMore && pageComplete && !snapshot.detailsDeferred,
      nextCursor: hasMore ? encodeLogCursor({
        ...snapshot, detailsDeferred: snapshot.detailsDeferred || !pageComplete,
        version: 1, mode: 'history', next: entries.length ? entries[entries.length - 1].revision + direction : from,
      }) : null,
      ...(read.stderr ? { stderr: read.stderr } : {}),
    };
  }
  for (const entry of available) {
    const paged = project(entry);
    entries.push(paged);
    while (toolResultBytes(response()) > options.maxBytes && shrinkPaths(paged, entry)) continue;
    if (toolResultBytes(response()) > options.maxBytes) {
      if (entries.length === 1) requireResponseFits(response(), options.maxBytes);
      entries.pop();
      break;
    }
  }
  let result = response();
  if (snapshot.query.includeRaw) {
    while (true) {
      result = response();
      result.stdout = entries.length
        ? (await readLogEntries(snapshot, from, entries[entries.length - 1].revision, entries.length, options)).stdout
        : read.stdout;
      if (toolResultBytes(result) <= options.maxBytes) break;
      if (entries.length <= 1) requireResponseFits(result, options.maxBytes);
      entries.pop();
    }
  }
  requireResponseFits(result, options.maxBytes);
  return result;
}
