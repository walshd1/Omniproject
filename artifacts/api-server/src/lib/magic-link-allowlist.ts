/**
 * The magic-link sign-in allow-list (`MAGIC_LINK_ALLOWED`) — who may sign in by e-mailed link.
 *
 * Kept in its own dependency-free module: the startup security check (which the setup tooling also
 * imports) reads it, and must not drag the mail, session and identity-provider modules in with it.
 */

/** The parsed `MAGIC_LINK_ALLOWED` list: whole addresses and domains, lower-cased. Empty ⇒ no list set. */
function allowList(env: Record<string, string | undefined>): { emails: Set<string>; domains: Set<string> } {
  const emails = new Set<string>();
  const domains = new Set<string>();
  for (const raw of (env["MAGIC_LINK_ALLOWED"] ?? "").split(",")) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    const at = entry.lastIndexOf("@");
    if (at > 0) emails.add(entry);
    else domains.add(at === 0 ? entry.slice(1) : entry);
  }
  return { emails, domains };
}

/** Whether a `MAGIC_LINK_ALLOWED` list is configured at all. */
export function magicLinkRestricted(env: Record<string, string | undefined> = process.env): boolean {
  const { emails, domains } = allowList(env);
  return emails.size + domains.size > 0;
}

/**
 * May this mailbox sign in by magic link? `MAGIC_LINK_ALLOWED` is a comma-separated list of addresses
 * (`ada@example.org`) and domains (`example.org` or `@example.org`, exact — a subdomain is a different
 * domain). Unset, every mailbox is admitted at the default role, which is the original behaviour and is
 * reported by the security self-check (security audit AUTHN-7). Guest invites are not sign-in requests
 * and are not subject to this list: an invite is addressed by a manager to one mailbox.
 */
export function magicLinkAdmits(email: string, env: Record<string, string | undefined> = process.env): boolean {
  const { emails, domains } = allowList(env);
  if (emails.size + domains.size === 0) return true;
  const address = email.trim().toLowerCase();
  if (emails.has(address)) return true;
  const at = address.lastIndexOf("@");
  return at > 0 && domains.has(address.slice(at + 1));
}
