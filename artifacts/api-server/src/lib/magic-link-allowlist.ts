/**
 * The magic-link sign-in allow-list (`MAGIC_LINK_ALLOWED`) — who may sign in by e-mailed link.
 *
 * Kept in its own dependency-free module: the startup security check (which the setup tooling also
 * imports) reads it, and must not drag the mail, session and identity-provider modules in with it.
 */

/** The parsed `MAGIC_LINK_ALLOWED` list: whole addresses and domains, lower-cased, and whether the
 *  list is the explicit "anyone" entry (`*`). Empty and not open ⇒ no list set. */
function allowList(env: Record<string, string | undefined>): { emails: Set<string>; domains: Set<string>; open: boolean } {
  const emails = new Set<string>();
  const domains = new Set<string>();
  let open = false;
  for (const raw of (env["MAGIC_LINK_ALLOWED"] ?? "").split(",")) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") { open = true; continue; }
    const at = entry.lastIndexOf("@");
    if (at > 0) emails.add(entry);
    else domains.add(at === 0 ? entry.slice(1) : entry);
  }
  return { emails, domains, open };
}

/** Whether `MAGIC_LINK_ALLOWED` names who may sign in: at least one address or domain, and no `*`. */
export function magicLinkRestricted(env: Record<string, string | undefined> = process.env): boolean {
  const { emails, domains, open } = allowList(env);
  return !open && emails.size + domains.size > 0;
}

/** Whether `MAGIC_LINK_ALLOWED` contains `*` — open sign-up, chosen explicitly. */
export function magicLinkOpen(env: Record<string, string | undefined> = process.env): boolean {
  return allowList(env).open;
}

/**
 * May this mailbox sign in by magic link? `MAGIC_LINK_ALLOWED` is a comma-separated list of addresses
 * (`ada@example.org`) and domains (`example.org` or `@example.org`, exact — a subdomain is a different
 * domain). With no list NOBODY is admitted: an unset list used to mean "every mailbox, at the default
 * role", which made turning the feature on equivalent to open sign-up (security audit AUTHN-7). Open
 * sign-up is still available, but it has to be asked for by name: `MAGIC_LINK_ALLOWED=*`. Guest invites
 * are not sign-in requests and are not subject to this list: an invite is addressed by a manager to one
 * mailbox.
 */
export function magicLinkAdmits(email: string, env: Record<string, string | undefined> = process.env): boolean {
  const { emails, domains, open } = allowList(env);
  if (open) return true;
  const address = email.trim().toLowerCase();
  if (emails.has(address)) return true;
  const at = address.lastIndexOf("@");
  return at > 0 && domains.has(address.slice(at + 1));
}
