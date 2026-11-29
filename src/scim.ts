// SCIM 2.0 provisioning (M4 "Harden", W10): auth.scim exposes /scim/v2 Users and
// Groups on the cockpit, authenticated by a single bearer token (the IdP's).
// Provisioned users map to cockpit roles by group (role_map, same shape as OIDC's)
// and — with auth.scim.issue_tokens — get a personal bearer token returned once,
// on create, which works on every cockpit API route like auth.tokens entries.
// Storage is one JSON file in the state dir; the cockpit stays zero-dependency.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Config, ScimConfig } from "./config";
import { sha256, shortId } from "./proc";

export type Role = "viewer" | "approver" | "admin";

export interface ScimUser {
  id: string;
  userName: string;
  active: boolean;
  displayName?: string;
  name?: { givenName?: string; familyName?: string };
  emails?: Array<{ value: string; primary?: boolean }>;
  groups: string[];
  /** SHA-256 of the issued token, so the store never keeps the token itself. */
  tokenHash?: string;
  meta: { created: string; lastModified: string };
}

export interface ScimGroup {
  id: string;
  displayName: string;
  members: string[];
  meta: { created: string; lastModified: string };
}

interface Store {
  users: ScimUser[];
  groups: ScimGroup[];
}

const now = () => new Date().toISOString();

export class ScimProvisioner {
  private store: Store;

  constructor(public cfg: Config, public storePath: string) {
    if (!existsSync(storePath)) {
      mkdirSync(dirname(storePath), { recursive: true });
      this.store = { users: [], groups: [] };
      this.save();
    } else {
      this.store = JSON.parse(readFileSync(storePath, "utf8"));
    }
  }

  private save() {
    writeFileSync(this.storePath, JSON.stringify(this.store, null, 2));
  }

  get scim(): ScimConfig { return this.cfg.auth.scim!; }

  roleFor(user: ScimUser): Role {
    // role_map keys are group display names; user.groups stores group ids
    const names = user.groups.map((gid) => this.store.groups.find((g) => g.id === gid)?.displayName ?? gid);
    for (const [k, role] of Object.entries(this.scim.roleMap)) if (names.includes(k)) return role;
    return "viewer";
  }

  /** Every issued token (hashed) → user, for cockpit authz. */
  tokenLookup(token: string): { name: string; role: Role } | undefined {
    const hash = sha256(token);
    const u = this.store.users.find((x) => x.tokenHash === hash && x.active);
    return u ? { name: u.userName, role: this.roleFor(u) } : undefined;
  }

  // ---------- Users ----------

  listUsers(filter?: string): { total: number; items: ScimUser[] } {
    let items = this.store.users;
    const m = /^userName\s+eq\s+"([^"]+)"/i.exec(filter ?? "");
    if (m) items = items.filter((u) => u.userName.toLowerCase() === m[1]!.toLowerCase());
    return { total: items.length, items };
  }

  getUser(id: string): ScimUser | undefined {
    return this.store.users.find((u) => u.id === id);
  }

  /** POST /Users. Returns the user and, when issue_tokens is on, a one-time personal token. */
  createUser(body: any): { user: ScimUser; token?: string } {
    const userName = String(body?.userName ?? "");
    if (!userName) throw new Error("scim: userName is required");
    if (this.store.users.some((u) => u.userName.toLowerCase() === userName.toLowerCase())) throw new Error(`scim: userName "${userName}" already exists`);
    const user: ScimUser = {
      id: `u-${shortId("").slice(1)}`,
      userName,
      active: body?.active !== false,
      displayName: body?.displayName ?? ([body?.name?.givenName, body?.name?.familyName].filter(Boolean).join(" ") || undefined),
      name: body?.name,
      emails: Array.isArray(body?.emails) ? body.emails : undefined,
      groups: [],
      meta: { created: now(), lastModified: now() },
    };
    let token: string | undefined;
    if (this.scim.issueTokens) {
      token = `tfab-scim-${crypto.randomUUID()}${crypto.randomUUID().slice(0, 8)}`;
      user.tokenHash = sha256(token);
    }
    this.store.users.push(user);
    // initial groups (SCIM allows "groups" on create)
    for (const g of Array.isArray(body?.groups) ? body.groups : []) {
      const gid = typeof g === "string" ? this.store.groups.find((x) => x.displayName === g)?.id ?? g : g?.value;
      if (gid && !user.groups.includes(gid)) {
        user.groups.push(gid);
        this.store.groups.find((x) => x.id === gid)?.members.push(user.id);
      }
    }
    this.save();
    return { user, token };
  }

  /** PUT (replace) / PATCH (SCIM patch ops) a user. */
  updateUser(id: string, body: any, isPatch = false): ScimUser {
    const u = this.getUser(id);
    if (!u) throw new Error(`scim: no user ${id}`);
    if (!isPatch) {
      Object.assign(u, {
        userName: String(body?.userName ?? u.userName),
        active: body?.active !== undefined ? body.active !== false : u.active,
        displayName: body?.displayName ?? u.displayName,
        name: body?.name ?? u.name,
        emails: Array.isArray(body?.emails) ? body.emails : u.emails,
      });
    } else {
      for (const op of Array.isArray(body?.Operations) ? body.Operations : []) {
        const path = String(op?.path ?? "");
        const value = op?.value;
        if (path === "active") u.active = value !== false && value !== "false";
        else if (path === "displayName") u.displayName = String(value);
        else if (path === "name.givenName" || path === "name.familyName") u.name = { ...u.name, ...(path.endsWith("givenName") ? { givenName: String(value) } : { familyName: String(value) }) };
        else if (/^emails/.test(path) && Array.isArray(value)) u.emails = value;
        else if (path === "userName") u.userName = String(value);
      }
    }
    u.meta.lastModified = now();
    this.save();
    return u;
  }

  deleteUser(id: string): void {
    const i = this.store.users.findIndex((u) => u.id === id);
    if (i < 0) throw new Error(`scim: no user ${id}`);
    this.store.users.splice(i, 1);
    for (const g of this.store.groups) g.members = g.members.filter((m) => m !== id);
    this.save();
  }

  // ---------- Groups ----------

  listGroups(): ScimGroup[] {
    return this.store.groups;
  }

  createGroup(displayName: string): ScimGroup {
    if (!displayName) throw new Error("scim: displayName is required");
    if (this.store.groups.some((g) => g.displayName.toLowerCase() === displayName.toLowerCase())) throw new Error(`scim: group "${displayName}" already exists`);
    const g: ScimGroup = { id: `g-${shortId("").slice(1)}`, displayName, members: [], meta: { created: now(), lastModified: now() } };
    this.store.groups.push(g);
    this.save();
    return g;
  }

  getGroup(id: string): ScimGroup | undefined {
    return this.store.groups.find((g) => g.id === id);
  }

  /** PATCH a group: Operations add/remove members (by value = user id). */
  patchGroup(id: string, body: any): ScimGroup {
    const g = this.getGroup(id);
    if (!g) throw new Error(`scim: no group ${id}`);
    for (const op of Array.isArray(body?.Operations) ? body.Operations : []) {
      const value = Array.isArray(op?.value) ? op.value : op?.value !== undefined ? [op.value] : [];
      for (const v of value) {
        const uid = typeof v === "string" ? v : v?.value;
        if (!uid) continue;
        if (String(op?.op).toLowerCase() === "add" && !g.members.includes(uid)) {
          g.members.push(uid);
          const u = this.getUser(uid);
          if (u && !u.groups.includes(id)) u.groups.push(id);
        } else if (String(op?.op).toLowerCase() === "remove") {
          g.members = g.members.filter((m) => m !== uid);
          const u = this.getUser(uid);
          if (u) u.groups = u.groups.filter((x) => x !== id);
        }
      }
    }
    g.meta.lastModified = now();
    this.save();
    return g;
  }

  deleteGroup(id: string): void {
    const i = this.store.groups.findIndex((g) => g.id === id);
    if (i < 0) throw new Error(`scim: no group ${id}`);
    for (const u of this.store.users) u.groups = u.groups.filter((x) => x !== id);
    this.store.groups.splice(i, 1);
    this.save();
  }
}

// ---------- SCIM JSON shapes ----------

export function userToScim(u: ScimUser, withToken?: string): any {
  return {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
    id: u.id,
    userName: u.userName,
    active: u.active,
    displayName: u.displayName,
    name: u.name,
    emails: u.emails,
    groups: u.groups.map((gid) => ({ value: gid })),
    meta: u.meta,
    ...(withToken ? { "urn:taktfab:params:scim:token": withToken } : {}),
  };
}

export function groupToScim(g: ScimGroup): any {
  return {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
    id: g.id,
    displayName: g.displayName,
    members: g.members.map((m) => ({ value: m })),
    meta: g.meta,
  };
}

export function listResponse(items: any[]): any {
  return {
    schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
    totalResults: items.length,
    startIndex: 1,
    itemsPerPage: items.length,
    Resources: items,
  };
}
