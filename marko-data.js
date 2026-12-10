// Supabase-backed data layer for the Marko web app.
//
// Exposes window.MarkoData.api(path, opts) with the SAME signature and return
// shapes the app used against the old Cloudflare Worker, so the dashboard's
// render code is untouched — only the transport changed. Paths map to Postgres
// queries (via supabase-js) and, for screenshots, to the private 'shots'
// Storage bucket (<project>/<pin>, member-only by RLS).
(() => {
  const sb = window.marko && window.marko.supabase;

  // ── shape mappers: DB rows → the JSON the app expects ──
  const mapComment = (c) => ({
    id: c.id, by: c.author_email, byName: c.author_name, text: c.text, at: c.created_at,
  });
  // Comments arrive ordered (every embed asks for created_at.asc), so there is
  // no client-side sort allocating two Date objects per comparison.
  const mapPin = (h) => ({
    id: h.id, pageUrl: h.page_url, selector: h.selector, xr: h.xr, yr: h.yr,
    comment: h.comment, severity: h.severity, status: h.status, assignee: h.assignee,
    due: h.due, device: h.device, viewport: h.viewport, hasShot: h.has_shot,
    createdBy: h.created_by_email, createdAt: h.created_at,
    comments: (h.comments || []).map(mapComment),
  });
  const mapProject = (p) => ({
    id: p.id, name: p.name, url: p.url, description: p.description || "",
    owner: p.owner_email, members: (p.project_members || []).map((m) => m.email),
    archived: !!p.archived, shareToken: p.share_token,
    createdAt: p.created_at, updatedAt: p.updated_at,
  });

  // Which of these member emails are still waiting for admin approval. RLS
  // only returns co-members' rows (an admin sees all, hence the filter).
  async function pendingOf(emails) {
    if (!emails.length) return [];
    const { data } = await sb.from("pending_users").select("email").in("email", emails);
    return (data || []).map((r) => r.email);
  }

  function countsOf(pins) {
    const c = { active: 0, resolved: 0, total: 0 };
    for (const p of pins) { c.total++; if (p.status === "resolved" || p.status === "done") c.resolved++; else c.active++; }
    return c;
  }
  // getSession() reads the cached session; getUser() would spend a network
  // round trip on /auth/v1/user for an id and email we already hold — and this
  // runs on every project, pin and comment write (once per row on CSV import).
  async function me() {
    const { data } = await sb.auth.getSession();
    if (!data.session || !data.session.user) throw new Error("unauthorized");
    return data.session.user;
  }
  // ── screenshots in Supabase Storage ──
  async function uploadShot(pid, pinId, dataUrl) {
    const blob = await (await fetch(dataUrl)).blob();
    const { error } = await sb.storage.from("shots").upload(`${pid}/${pinId}`, blob, { contentType: blob.type || "image/png" });
    if (error) throw new Error("shot_upload_failed");
  }
  function removeShot(pid, pinId) {
    dropShot(pid, pinId);
    return sb.storage.from("shots").remove([`${pid}/${pinId}`]).catch(() => {});
  }
  // A shot is written once and never changes, so cache the object URL per pin.
  // Without this, reopening a drawer re-downloads the image and strands another
  // blob that nothing ever revokes.
  const shotCache = new Map();
  async function getShot(pid, pinId) {
    const key = `${pid}/${pinId}`;
    if (shotCache.has(key)) return { shot: shotCache.get(key) };
    const { data, error } = await sb.storage.from("shots").download(`${pid}/${pinId}`);
    if (error) return { shot: null };
    const url = URL.createObjectURL(data);
    shotCache.set(key, url);
    return { shot: url };
  }
  function dropShot(pid, pinId) {
    const key = `${pid}/${pinId}`;
    const url = shotCache.get(key);
    if (url) { try { URL.revokeObjectURL(url); } catch {} shotCache.delete(key); }
  }
  // Called when leaving a project: its shots can no longer be on screen.
  function releaseShots(pid) {
    for (const key of [...shotCache.keys()]) {
      if (key.startsWith(pid + "/")) {
        try { URL.revokeObjectURL(shotCache.get(key)); } catch {}
        shotCache.delete(key);
      }
    }
  }

  function fail(e) {
    const msg = (e && e.message) || String(e);
    const err = new Error(msg);
    err.data = { error: msg };
    return err;
  }

  // ── the router ──
  async function api(path, opts = {}) {
    if (!sb) throw new Error("supabase not initialised");
    const method = (opts.method || "GET").toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : {};
    const [rawPath, query = ""] = path.split("?");
    const seg = rawPath.split("/").filter(Boolean); // e.g. ["projects","<id>","pins","<hid>"]

    try {
      // /projects  and  /projects/find
      if (seg[0] === "projects" && seg.length === 1) {
        if (method === "POST") {
          const u = await me();
          const { data, error } = await sb.from("projects")
            // owner is left to the column default (auth.uid()), so a stale
            // client session can't disagree with the token and trip
            // projects_insert.
            .insert({ name: body.name, url: body.url || "", description: body.description || "", owner_email: u.email })
            .select("*, project_members(email)").single();
          if (error) throw error;
          return { project: mapProject(data) };
        }
        // One round trip: the pin statuses ride along as an embed instead of a
        // second query that re-filters the same project ids.
        const { data, error } = await sb.from("projects")
          .select("*, project_members(email), pins(status)")
          .order("updated_at", { ascending: false });
        if (error) throw error;
        return { projects: data.map((p) => ({ ...mapProject(p), counts: countsOf(p.pins || []) })) };
      }

      // /projects/:id [ /pins/:hid [ /comments | /shot ] | /invites ]
      if (seg[0] === "projects" && seg[1]) {
        const pid = seg[1];

        if (seg.length === 2) {
          if (method === "GET") {
            const { data: proj, error } = await sb.from("projects")
              .select("*, project_members(email)").eq("id", pid).single();
            if (error) throw new Error("not_found");
            const project = mapProject(proj);
            const [{ data: pins }, pending] = await Promise.all([
              sb.from("pins")
                .select("*, comments(*)").eq("project_id", pid)
                .order("created_at")
                .order("created_at", { referencedTable: "comments", ascending: true }),
              pendingOf(project.members),
            ]);
            project.pending = pending;
            return { project, pins: (pins || []).map(mapPin) };
          }
          if (method === "PATCH") {
            const patch = { updated_at: new Date().toISOString() };
            for (const k of ["name", "url", "description", "archived"]) if (k in body) patch[k] = body[k];
            const { data, error } = await sb.from("projects").update(patch).eq("id", pid)
              .select("*, project_members(email)").single();
            if (error) throw error;
            return { project: mapProject(data) };
          }
          if (method === "DELETE") {
            const { error } = await sb.from("projects").delete().eq("id", pid);
            if (error) throw error;
            return { ok: true };
          }
        }

        if (seg[2] === "invites" && method === "POST") {
          // Route through the invite-user Edge Function: it adds members and
          // sends Supabase's invite email to brand-new addresses (needs the
          // service-role key, so it can't run here in the browser).
          const { data, error } = await sb.functions.invoke("invite-user", {
            body: { projectId: pid, emails: body.emails || [] },
          });
          if (error) throw error;
          const { data: all } = await sb.from("project_members").select("email").eq("project_id", pid);
          const members = (all || []).map((m) => m.email);
          return { members, pending: await pendingOf(members), added: data.added || [], emailed: data.emailed || [] };
        }

        if (seg[2] === "members" && method === "DELETE") {
          // Owner-only via RLS; a non-owner's delete simply affects no rows.
          const { error } = await sb.from("project_members").delete().eq("project_id", pid).eq("email", body.email);
          if (error) throw error;
          const { data: all } = await sb.from("project_members").select("email").eq("project_id", pid);
          return { members: (all || []).map((m) => m.email) };
        }

        if (seg[2] === "pins" && seg.length === 3 && method === "POST") {
          const u = await me();
          const row = {
            project_id: pid, page_url: body.pageUrl || "", selector: body.selector || "",
            xr: body.xr || 0, yr: body.yr || 0, comment: body.comment || "",
            severity: body.severity || "neutral", status: body.status || "backlog", assignee: body.assignee || "",
            due: Number.isFinite(body.due) ? body.due : null, device: body.device || "desktop",
            viewport: body.viewport || "", has_shot: false,
            created_by: u.id, created_by_email: u.email,
          };
          // A brand-new pin has no comments; no point asking for the embed.
          const { data, error } = await sb.from("pins").insert(row).select("*").single();
          if (error) throw error;
          if (body.shot) {
            try {
              await uploadShot(pid, data.id, body.shot);
              await sb.from("pins").update({ has_shot: true }).eq("id", data.id);
              data.has_shot = true;
            } catch { /* pin still saved without its shot */ }
          }
          return { pin: mapPin(data) };
        }

        if (seg[2] === "pins" && seg[3]) {
          const hid = seg[3];
          if (seg[4] === "shot") {
            if (method === "PUT") { await uploadShot(pid, hid, body.shot); await sb.from("pins").update({ has_shot: true }).eq("id", hid); return { ok: true }; }
            if (method === "DELETE") { await removeShot(pid, hid); return { ok: true }; }
            return await getShot(pid, hid);
          }
          if (seg[4] === "comments" && method === "POST") {
            const u = await me();
            const name = (u.user_metadata || {}).name || u.email.split("@")[0];
            const { data, error } = await sb.from("comments")
              .insert({ pin_id: hid, project_id: pid, author: u.id, author_email: u.email, author_name: name, text: body.text })
              .select("*").single();
            if (error) throw error;
            return { comment: mapComment(data) };
          }
          if (method === "PATCH") {
            // Callers apply the change to their local pin first and never read
            // this back, so don't drag the pin's whole comment thread with it.
            const patch = {};
            for (const k of ["comment", "severity", "status", "assignee", "due"]) if (k in body) patch[k] = body[k];
            const { data, error } = await sb.from("pins").update(patch).eq("id", hid).select("*").single();
            if (error) throw error;
            return { pin: mapPin(data) };
          }
          if (method === "DELETE") {
            // Both deletes are independent; the shot leg is best-effort.
            const shotGone = removeShot(pid, hid);
            const { error } = await sb.from("pins").delete().eq("id", hid);
            await shotGone;
            if (error) throw error;
            return { ok: true };
          }
        }
      }

      // /avatars → { email: photoUrl } for everyone with a photo. RLS returns
      // every profile to approved users, only your own to pending ones.
      if (seg[0] === "avatars") {
        const { data } = await sb.from("profiles").select("email,avatar_url").neq("avatar_url", "");
        return Object.fromEntries((data || []).map((r) => [String(r.email).toLowerCase(), r.avatar_url]));
      }

      // /me
      if (seg[0] === "me") {
        const u = await me();
        if (method === "PATCH") {
          const patch = {};
          if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim();
          if (body.prefs && typeof body.prefs === "object") patch.prefs = body.prefs;
          const { data, error } = await sb.from("profiles").update(patch).eq("id", u.id).select("email,name,prefs").single();
          if (error) throw error;
          // Keep auth metadata in sync so the name survives a fresh session load.
          if (patch.name) { try { await sb.auth.updateUser({ data: { name: patch.name } }); } catch {} }
          return { email: data.email, name: data.name, prefs: data.prefs };
        }
        const { data } = await sb.from("profiles").select("email,name,prefs").eq("id", u.id).single();
        return { email: u.email, name: (data && data.name) || "", prefs: (data && data.prefs) || { mention: true, newComment: true, invited: true } };
      }

      // /admin  [ /users/:id | /admins ] — every leg is re-checked server-side
      // by is_admin(), so a non-admin calling these just gets "forbidden".
      if (seg[0] === "admin") {
        if (seg[1] === "me") {
          // Boot-time "who am I": admin, and still waiting for approval.
          // `=== false` so an RPC error never locks anyone out.
          const [{ data }, { data: ok }] = await Promise.all([sb.rpc("is_admin"), sb.rpc("is_approved")]);
          return { admin: data === true, pending: ok === false };
        }
        if (seg.length === 1) {
          const { data, error } = await sb.rpc("admin_overview");
          if (error) throw error;
          return data;
        }
        if (seg[1] === "users" && seg[2] && method === "DELETE") {
          // keep = project ids that move to the calling admin; the user's other
          // projects are deleted with them.
          const { data, error } = await sb.rpc("admin_delete_user", { uid: seg[2], keep: body.keep || [] });
          if (error) throw error;
          return data;
        }
        if (seg[1] === "users" && seg[2] && method === "PATCH") {
          const { error } = body.approve
            ? await sb.from("pending_users").delete().eq("id", seg[2])
            : await sb.rpc("admin_set_disabled", { uid: seg[2], off: !!body.disabled });
          if (error) throw error;
          return { ok: true };
        }
        if (seg[1] === "admins") {
          const email = String(body.email || "").trim().toLowerCase();
          const u = await me();
          const { error } = method === "DELETE"
            ? await sb.from("admins").delete().eq("email", email)
            : await sb.from("admins").insert({ email, added_by: u.email });
          if (error) throw error;
          return { ok: true };
        }
      }

      // /auth/change-password
      if (rawPath === "/auth/change-password" && method === "POST") {
        const { error } = await sb.auth.updateUser({ password: body.newPassword });
        if (error) throw error;
        return { ok: true };
      }

      // /notifications
      if (seg[0] === "notifications") {
        if (method === "POST") {
          let q = sb.from("notifications").update({ read: true });
          q = body.all === true ? q.eq("read", false) : q.in("id", body.ids || []);
          await q;
          // head+count: Postgres returns the number, not every notification row.
          const { count } = await sb.from("notifications")
            .select("id", { count: "exact", head: true }).eq("read", false);
          return { ok: true, unread: count || 0 };
        }
        const { data } = await sb.from("notifications").select("*").order("created_at", { ascending: false }).limit(100);
        const notes = (data || []).map((n) => ({
          id: n.id, read: n.read, at: n.created_at, kind: n.kind,
          projectId: n.project_id, pinId: n.pin_id, projectName: n.project_name,
          pageUrl: n.page_url, byEmail: n.by_email, byName: n.by_name, text: n.text,
        }));
        return { notifications: notes, unread: notes.filter((n) => !n.read).length };
      }

      throw new Error("unrouted: " + method + " " + rawPath);
    } catch (e) {
      if ((e.message || "").toLowerCase().includes("jwt") || (e.message || "").includes("unauthorized")) {
        throw new Error("unauthorized");
      }
      throw fail(e);
    }
  }

  window.MarkoData = { api, releaseShots };
})();
