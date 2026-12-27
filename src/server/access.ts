// Which other accounts' documents the site shows: the owner's decision per account
// (DID), made on the management page (manage.ts). An account without a decision waits
// and is not shown. The record is one JSON object in S3 (Garage), written before a
// decision counts, so it does not depend on the node or the Pod. While it has never been
// read, nobody is allowed.
import { AwsClient } from 'aws4fetch';
import { DID } from '../build/safe.ts';

export type Standing = 'allow' | 'block';
export interface Entry { did: string; standing: Standing; name: string; handle: string; at: string }
export interface Store {
  read(): Promise<string | null>; // null: there is none yet
  write(text: string): Promise<void>;
}

function parse(text: string | null): Map<string, Entry> {
  if (text === null) return new Map();
  const accounts = JSON.parse(text)?.accounts;
  if (!Array.isArray(accounts)) throw new Error('not an access record');
  return new Map(accounts.map((e: any): [string, Entry] => {
    if (!DID.test(e?.did) || (e.standing !== 'allow' && e.standing !== 'block')) throw new Error('not an access record');
    return [e.did, { did: e.did, standing: e.standing, name: String(e.name ?? ''), handle: String(e.handle ?? ''), at: String(e.at ?? '') }];
  }));
}

export class Access {
  private entries: Map<string, Entry> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private store: Store;
  constructor(store: Store) { this.store = store; }

  /** One at a time, so that a slow read never undoes a later decision. */
  private serial<T>(f: () => Promise<T>): Promise<T> {
    const p = this.queue.then(f, f);
    this.queue = p.catch(() => {});
    return p;
  }

  /** Reads the record again. A failure throws and keeps the last good one. */
  load(): Promise<void> {
    return this.serial(async () => { this.entries = parse(await this.store.read()); });
  }

  /** The record has been read at least once. */
  get ready(): boolean { return this.entries !== null; }
  of = (did: string): Standing | undefined => this.entries?.get(did)?.standing;
  list(): Entry[] { return [...(this.entries?.values() ?? [])].sort((a, b) => b.at.localeCompare(a.at)); }

  /** Decides about an account (null: back to waiting). Counts only once it is written. */
  decide(who: { did: string; name: string; handle: string }, standing: Standing | null): Promise<void> {
    return this.serial(async () => {
      const next = parse(await this.store.read()); // unreadable: throws, and is not overwritten
      if (standing) next.set(who.did, { ...who, standing, at: new Date().toISOString() });
      else next.delete(who.did);
      await this.store.write(JSON.stringify({ accounts: [...next.values()] }));
      this.entries = next;
    });
  }
}

/** One object in an S3 bucket (path-style, as Garage). */
export function s3Object(o: { url: string; region: string; accessKeyId: string; secretAccessKey: string }): Store {
  const s3 = new AwsClient({ accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey, region: o.region, service: 's3', retries: 2 });
  const fail = async (what: string, r: Response) => new Error(`access record: ${what}: HTTP ${r.status}`);
  return {
    async read() {
      const r = await s3.fetch(o.url, { signal: AbortSignal.timeout(10_000) });
      const text = await r.text();
      // a missing bucket is a mistake, not an empty record
      if (r.status === 404 && text.includes('<Code>NoSuchKey</Code>')) return null;
      if (!r.ok) throw await fail('read', r);
      return text;
    },
    async write(text) {
      const r = await s3.fetch(o.url, { method: 'PUT', body: text, headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000) });
      await r.arrayBuffer();
      if (!r.ok) throw await fail('write', r);
    },
  };
}
