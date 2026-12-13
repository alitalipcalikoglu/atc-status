/**
 * The public RSS 2.0 feed of incidents and maintenance, written by hand: every text node and
 * attribute is escaped, and characters XML 1.0 does not allow are dropped.
 */
export class Feed {
  /** Characters not allowed in XML 1.0 (C0 controls other than tab, LF, CR; lone surrogates; U+FFFE/F). */
  static INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

  /** @param {unknown} v */
  static escape(v) {
    return String(v).replace(Feed.INVALID, '').replace(/[&<>"']/g, (c) => /** @type {Record<string, string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
  }

  /**
   * @param {{ title: string, link: string, updatedAt: number, entries: { id: string, title: string, description: string, at: number }[] }} d
   *   `link`: the status page (absolute when STATUS_PUBLIC_URL is set).
   */
  static render(d) {
    const e = Feed.escape;
    const items = d.entries.map((i) => `
    <item>
      <title>${e(i.title)}</title>
      <link>${e(d.link)}</link>
      <guid isPermaLink="false">${e(i.id)}</guid>
      <pubDate>${e(new Date(i.at).toUTCString())}</pubDate>
      <description>${e(i.description)}</description>
    </item>`).join('');
    return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${e(d.title)}</title>
    <link>${e(d.link)}</link>
    <description>${e(`Incidents and maintenance on ${d.title}`)}</description>
    <language>en</language>
    <lastBuildDate>${e(new Date(d.updatedAt).toUTCString())}</lastBuildDate>
    <ttl>1</ttl>${items}
  </channel>
</rss>
`;
  }
}
