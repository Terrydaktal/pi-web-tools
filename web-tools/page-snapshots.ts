import { randomUUID } from 'node:crypto';
import type { PageMetadata } from './page-metadata.ts';
import type { PdfPages } from './pdf.ts';
import type { ArchiveCapture } from './wayback.ts';

export interface PageSnapshot {
  url: string;
  finalUrl: string;
  title: string;
  markdown: string;
  usedReadability: boolean;
  contentType?: string;
  metadata?: PageMetadata;
  archive?: ArchiveCapture;
  pdfPages?: PdfPages;
}

/** Keep only rendered text, scoped to the Pi session that fetched it. */
export class PageSnapshots {
  private entries = new Map<string, { owner: string; page: PageSnapshot; size: number; expiresAt: number; timer: ReturnType<typeof setTimeout> }>();
  private bytes = 0;

  retain(owner: string, page: PageSnapshot): string | undefined {
    const { url, finalUrl, title, markdown, metadata, archive, pdfPages, contentType } = page;
    const info = JSON.stringify({ metadata, archive, pdfPages, contentType });
    const size = [url, finalUrl, title, markdown, info === '{}' ? '' : info]
      .reduce((total, value) => total + Buffer.byteLength(value), 0);
    if (size > 2 * 1024 * 1024) return undefined;
    while (this.entries.size >= 16 || this.bytes + size > 8 * 1024 * 1024) {
      this.remove(this.entries.keys().next().value!);
    }
    const id = randomUUID();
    const lifetime = 30 * 60_000;
    const expiresAt = Date.now() + lifetime;
    const timer = setTimeout(() => this.remove(id), lifetime);
    timer.unref();
    this.entries.set(id, { owner, page, size, expiresAt, timer });
    this.bytes += size;
    return id;
  }

  read(owner: string, id: string): PageSnapshot {
    const entry = this.entries.get(id);
    if (!entry || entry.owner !== owner || entry.expiresAt <= Date.now()) {
      throw new Error('Page snapshot unavailable in this session. Supply the URL to fetch a new version.');
    }
    return entry.page;
  }

  clearOwner(owner: string) {
    for (const [id, entry] of this.entries) if (entry.owner === owner) this.remove(id);
  }

  private remove(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.bytes -= entry.size;
    this.entries.delete(id);
  }
}
