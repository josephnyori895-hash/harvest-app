// Small Groups — system-admin creates groups, appoints a group admin, and
// stays as group admin, group member, or leaves entirely (their choice).
// Group admins: approve join requests, promote/demote members, remove members.
// Members: request to join, leave, see who's in the group.
import { query, uuid } from '../lib/db.js'
import { requireMember } from '../lib/auth.js'
import { hasCap } from '../lib/capabilities.js'
import { jsonResponse, errorResponse, readJson } from '../lib/http.js'
import { mediaUrlOrNull, isReadableKey } from '../lib/media.js'

function slugify(name) {
  return String(name).trim().toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
}

async function getGroup(env, slug) {
  const { rows } = await query(env, 'SELECT id, slug, name, description, community, invite_only, allow_member_edit_info, allow_member_send, allow_member_add, allow_member_invite, approve_new_members, send_message_history, invite_token, lat, lng, location_label, location_radius, meeting_time, avatar_key, chat_background_key, created_by, created_at FROM groups WHERE slug=?', [String(slug).slice(0, 80)])
  return rows[0] || null
}

async function myGroupRole(env, groupId, userId) {
  const { rows } = await query(env, `SELECT role FROM group_members WHERE group_id=? AND user_id=?`, [groupId, userId])
  return rows[0]?.role || null
}

async function audit(env, actor, action, targetId, meta = {}) {
  await query(
    env,
    `INSERT INTO audit_log (actor_id, actor_role, action, target_type, target_id, meta, created_at) VALUES (?,?,?,'group',?,?,?)`,
    [actor.id, actor.role, action, targetId, JSON.stringify(meta), new Date().toISOString()],
  ).catch(() => {})
}

// A community (congregation) hosts between 3 and 10 small groups.
// MAX is a hard rule enforced at creation.
const COMMUNITY_MAX_GROUPS = 10

async function communityGroupCounts(env) {
  const { rows } = await query(env, `SELECT community, COUNT(*) AS n FROM groups WHERE community <> '' GROUP BY community`)
  const map = {}
  for (const r of rows) map[r.community] = Number(r.n) || 0
  return map
}

export async function handleGroups(request, env, ctx) {
  const url = new URL(request.url)
  const path = url.pathname
  const method = request.method
  const user = ctx.user

  // GET /api/groups — all groups with member counts + viewer's role in each,
  // plus per-community counts (each community hosts 3-10 groups).
  if (path === '/api/groups' && method === 'GET') {
    // Public catalog: signup needs current groups before authentication.
    // Membership/request fields are populated only for authenticated members.
    const fresh = user ? await requireMember(env, user) : null
    const { rows } = await query(
      env,
      // Never select invite_token here: this catalog is public, and a leaked
      // token would let anyone join an invite-only group.
      `SELECT g.id, g.slug, g.name, g.description, g.community, g.invite_only, g.allow_member_edit_info, g.allow_member_send, g.allow_member_add, g.allow_member_invite, g.approve_new_members, g.send_message_history, g.lat, g.lng, g.location_label, g.location_radius, g.meeting_time, COUNT(gm.user_id) AS member_count
         FROM groups g LEFT JOIN group_members gm ON gm.group_id = g.id
        GROUP BY g.id ORDER BY g.community ASC, g.name ASC`,
    )
    const mineMap = new Map()
    const pendingSet = new Set()
    if (fresh) {
      const mine = await query(env, 'SELECT group_id, role FROM group_members WHERE user_id=?', [fresh.id])
      mine.rows.forEach(r => mineMap.set(r.group_id, r.role))
      const pending = await query(env, `SELECT DISTINCT group_id FROM group_invites WHERE invited_user_id=? AND status='pending'`, [fresh.id])
      pending.rows.forEach(r => pendingSet.add(r.group_id))
    }
    const out = rows.map(r => ({ ...r, member_count: Number(r.member_count) || 0, my_role: mineMap.get(r.id) || null, joined: mineMap.has(r.id), is_group_admin: mineMap.get(r.id) === 'admin', add_only: !!r.invite_only, my_request: pendingSet.has(r.id) ? 'pending' : null }))
    const communities = await communityGroupCounts(env)
    return jsonResponse({ groups: out, communities })
  }

  // POST /api/groups/communities/rename — rename a community everywhere.
  // A community is only a label stored on each group, so without this an admin
  // had to open 36 groups to rename one congregation safely.
  if (path === '/api/groups/communities/rename' && method === 'POST') {
    const fresh = await requireMember(env, user)
    if (fresh.role !== 'admin') return errorResponse('admin required', 403)
    const body = await readJson(request)
    const from = String(body.from || '').trim().slice(0, 80)
    const to = String(body.to || '').trim().slice(0, 80)
    if (!from) return errorResponse('current community required', 400)
    if (to.length < 2) return errorResponse('new community name required', 400)
    if (from.toLowerCase() === to.toLowerCase()) return errorResponse('choose a different community name', 400)
    const current = await query(env, 'SELECT COUNT(*) AS n FROM groups WHERE community=?', [from])
    const n = Number(current.rows[0]?.n) || 0
    if (!n) return errorResponse('community not found', 404)
    const target = await query(env, 'SELECT COUNT(*) AS n FROM groups WHERE community=?', [to])
    if ((Number(target.rows[0]?.n) || 0) + n > 10) return errorResponse('that community already has 10 groups', 409)
    await query(env, 'UPDATE groups SET community=? WHERE community=?', [to, from])
    await audit(env, fresh, 'community_renamed', from, { from, to, groups: n })
    return jsonResponse({ renamed: n, from, to })
  }

  // GET /api/groups/mine — only groups the viewer belongs to.
  if (path === '/api/groups/mine' && method === 'GET') {
    const fresh = await requireMember(env, user)
    const { rows } = await query(
      env,
      `SELECT g.id, g.slug, g.name, g.description, gm.role AS my_role
         FROM group_members gm JOIN groups g ON g.id = gm.group_id
        WHERE gm.user_id=? ORDER BY g.name ASC`,
      [fresh.id],
    )
    return jsonResponse({ groups: rows })
  }

  // POST /api/groups — system admin, or a leader granted "create_groups".
  if (path === '/api/groups' && method === 'POST') {
    const fresh = await requireMember(env, user)
    if (fresh.role !== 'admin' && !hasCap(fresh, 'create_groups')) return errorResponse('group creation is granted by the admin', 403)
    const body = await readJson(request)
    const name = String(body.name || '').trim().slice(0, 80)
    const description = String(body.description || '').trim().slice(0, 300) || ''
    const adminUsername = String(body.admin_username || '').trim().toLowerCase()
    const stayAs = body.creator_participation // 'admin' | 'member' | 'none'
    const community = String(body.community || '').trim().slice(0, 80)
    if (name.length < 2) return errorResponse('group name required', 400)
    const slug = slugify(body.slug || name)
    if (!slug) return errorResponse('invalid group name', 400)
    if (await getGroup(env, slug)) return errorResponse('group already exists', 409)
    // Names are the key members and the map use (users.group_name, saved group
    // centres), so two groups may never share one, even with different slugs.
    const sameName = await query(env, 'SELECT id FROM groups WHERE lower(name)=lower(?) LIMIT 1', [name])
    if (sameName.rows[0]) return errorResponse('a group with that name already exists', 409)
    // Community rule: a community hosts at most 10 groups (3 is the healthy minimum).
    if (community) {
      const counts = await communityGroupCounts(env)
      if ((counts[community] || 0) >= COMMUNITY_MAX_GROUPS) {
        return errorResponse(`"${community}" already has the maximum of ${COMMUNITY_MAX_GROUPS} groups`, 400)
      }
    }

    const id = uuid()
    await query(env, 'INSERT INTO groups (id, slug, name, description, community, invite_only, created_by, created_at) VALUES (?,?,?,?,?,1,?,?)', [id, slug, name, description, community, fresh.id, new Date().toISOString()])

    // Appoint the group admin (must be an existing active member).
    if (adminUsername) {
      const t = await query(env, 'SELECT id, username FROM users WHERE username=? AND active=1', [adminUsername])
      if (!t.rows[0]) return errorResponse(`user "${adminUsername}" not found`, 404)
      await query(env, `INSERT INTO group_members (group_id, user_id, role) VALUES (?,?,'admin') ON CONFLICT (group_id, user_id) DO UPDATE SET role='admin'`, [id, t.rows[0].id])
    }

    // Respect the creator's participation choice.
    // 'none'    → creator stays out entirely (e.g. the system admin creating a
    //             group on behalf of an appointed leader).
    // 'member'  → creator joins as a plain member.
    // default   → creator becomes the first group admin, mirroring WhatsApp's
    //             creator-ownership model so the group is manageable at once.
    if (stayAs === 'member') {
      await query(env, `INSERT INTO group_members (group_id, user_id, role) VALUES (?,?,'member') ON CONFLICT (group_id, user_id) DO NOTHING`, [id, fresh.id])
    } else if (stayAs !== 'none') {
      await query(env, `INSERT INTO group_members (group_id, user_id, role) VALUES (?,?,'admin') ON CONFLICT (group_id, user_id) DO UPDATE SET role='admin'`, [id, fresh.id])
    }

    await audit(env, fresh, 'group_created', id, { name, admin_username: adminUsername || null, creator_participation: stayAs || 'none', community: community || null })
    return jsonResponse({ group: { id, slug, name, description, community, member_count: 1 } }, 201)
  }

  // Everything below is /api/groups/:slug...
  const m = path.match(/^\/api\/groups\/([^/]+)(?:\/(.*))?$/)
  if (!m) return null
  const slug = decodeURIComponent(m[1])
  const sub = m[2] ? decodeURIComponent(m[2]) : null

  // GET /api/groups/:slug — group info + member list (leaders first).
  if (!sub && method === 'GET') {
    await requireMember(env, user)
    const g = await getGroup(env, slug)
    if (!g) return errorResponse('group not found', 404)
    const { rows } = await query(
      env,
      `SELECT u.id, u.username, u.name, u.group_name, u.verified, gm.role, gm.joined_at
         FROM group_members gm JOIN users u ON u.id = gm.user_id
        WHERE gm.group_id=? AND u.active=1
        ORDER BY CASE gm.role WHEN 'admin' THEN 0 ELSE 1 END, u.username ASC LIMIT 200`,
      [g.id],
    )
    rows.forEach(r => { r.verified = !!r.verified })
    return jsonResponse({
      group: {
        ...g,
        avatar_url: await mediaUrlOrNull(env, g.avatar_key, 3600),
        chat_background_url: await mediaUrlOrNull(env, g.chat_background_key, 3600),
      },
      members: rows,
    })
  }

  // POST /api/groups/:slug/leave — any member (incl. group admin) can leave.
  if (sub === 'leave' && method === 'POST') {
    const fresh = await requireMember(env, user)
    const g = await getGroup(env, slug)
    if (!g) return errorResponse('group not found', 404)
    const role = await myGroupRole(env, g.id, fresh.id)
    if (!role) return errorResponse('you are not in this group', 400)
    if (role === 'admin') {
      const { rows } = await query(env, `SELECT COUNT(*) AS n FROM group_members WHERE group_id=? AND role='admin'`, [g.id])
      if (Number(rows[0]?.n || 0) <= 1) return errorResponse('you are the only admin of this group — appoint another admin first (or ask the system admin)', 400)
    }
    await query(env, 'DELETE FROM group_members WHERE group_id=? AND user_id=?', [g.id, fresh.id])
    return jsonResponse({ ok: true, left: true })
  }

  // POST /api/groups/:slug/join — member asks to join (creates a pending invite).
  if (sub === 'join' && method === 'POST') {
    const fresh = await requireMember(env, user)
    const g = await getGroup(env, slug)
    if (!g) return errorResponse('group not found', 404)
    if (await myGroupRole(env, g.id, fresh.id)) return errorResponse('already a member', 409)
    // Add-only groups: members cannot self-join at all. The admin adds them
    // directly (POST /api/groups/:slug/members) or from Group Settings.
    if (g.invite_only && fresh.role !== 'admin') {
      return errorResponse('this group is add-only — ask the admin to add you', 403)
    }
    // Reuse the pending-requests table: an approved request = membership.
    // PASTOR POWER: the admin joins straight through — approval queues are
    // for members; nothing queues him for his own decision.
    if (fresh.role !== 'admin') {
      const existing = await query(env, `SELECT id, status FROM group_invites WHERE group_id=? AND invited_user_id=? ORDER BY created_at DESC LIMIT 1`, [g.id, fresh.id])
      if (existing.rows[0]?.status === 'pending') return jsonResponse({ status: 'pending', invite_id: existing.rows[0].id })
      const id = uuid()
      await query(
        env,
        `INSERT INTO group_invites (id, group_id, invited_username, invited_user_id, inviter_id, status, created_at) VALUES (?,?,?,?,?,'pending',?)`,
        [id, g.id, fresh.username, fresh.id, fresh.id, new Date().toISOString()],
      )
      return jsonResponse({ status: 'pending', invite_id: id }, 201)
    }
    await query(env, "INSERT INTO group_members (group_id, user_id, role) VALUES (?,?,'admin') ON CONFLICT(group_id, user_id) DO NOTHING", [g.id, fresh.id])
    return jsonResponse({ status: 'joined' }, 201)
  }

  // GET /api/groups/:slug/requests — pending join requests (group admin only).
  if (sub === 'requests' && method === 'GET') {
    const fresh = await requireMember(env, user)
    const g = await getGroup(env, slug)
    if (!g) return errorResponse('group not found', 404)
    const role = await myGroupRole(env, g.id, fresh.id)
    if (fresh.role !== 'admin' && role !== 'admin' && !hasCap(fresh, 'manage_groups')) return errorResponse('group admin required', 403)
    const { rows } = await query(
      env,
      `SELECT i.id, i.invited_username AS username, u.name, i.created_at
         FROM group_invites i LEFT JOIN users u ON u.id = i.invited_user_id
        WHERE i.group_id=? AND i.status='pending' ORDER BY i.created_at ASC LIMIT 100`,
      [g.id],
    )
    return jsonResponse({ requests: rows })
  }

  // POST /api/groups/:slug/requests/:id/approve — approve or reject a request.
  if (sub && sub.match(/^requests\/[^/]+\/approve$/) && method === 'POST') {
    const fresh = await requireMember(env, user)
    const g = await getGroup(env, slug)
    if (!g) return errorResponse('group not found', 404)
    const role = await myGroupRole(env, g.id, fresh.id)
    if (fresh.role !== 'admin' && role !== 'admin' && !hasCap(fresh, 'manage_groups')) return errorResponse('group admin required', 403)
    const inviteId = sub.split('/')[1]
    const body = await readJson(request).catch(() => ({}))
    const approve = body.approve !== false
    const inv = await query(env, `SELECT * FROM group_invites WHERE id=? AND group_id=?`, [inviteId, g.id])
    if (!inv.rows[0]) return errorResponse('request not found', 404)
    if (inv.rows[0].status !== 'pending') return errorResponse(`already ${inv.rows[0].status}`, 409)
    await query(env, `UPDATE group_invites SET status=?, reviewed_by=?, reviewed_at=? WHERE id=?`, [approve ? 'approved' : 'rejected', fresh.id, new Date().toISOString(), inviteId])
    if (approve && inv.rows[0].invited_user_id) {
      await query(env, `INSERT INTO group_members (group_id, user_id, role) VALUES (?,?,'member') ON CONFLICT (group_id, user_id) DO NOTHING`, [g.id, inv.rows[0].invited_user_id])
    }
    return jsonResponse({ ok: true, status: approve ? 'approved' : 'rejected' })
  }

  // POST /api/groups/:slug/members (system admin or manage_groups leader) —
  // direct add without a request (admin overrides invite-only).
  if (sub === 'members' && method === 'POST') {
    const fresh = await requireMember(env, user)
    const g = await getGroup(env, slug)
    if (!g) return errorResponse('group not found', 404)
    const actorRole = await myGroupRole(env, g.id, fresh.id)
    const canManage = fresh.role === 'admin' || actorRole === 'admin' || hasCap(fresh, 'manage_groups')
    if (!canManage && !g.allow_member_add) return errorResponse('only group admins can add members', 403)
    const body = await readJson(request)
    const uname = String(body.username || '').trim().toLowerCase()
    const role = body.role === 'admin' ? 'admin' : 'member'
    if (!uname) return errorResponse('username required', 400)
    const t = await query(env, 'SELECT id, username FROM users WHERE username=? AND active=1', [uname])
    if (!t.rows[0]) return errorResponse('user not found', 404)
    const existing = await query(env, 'SELECT role FROM group_members WHERE group_id=? AND user_id=?', [g.id, t.rows[0].id])
    if (role === 'member' && existing.rows[0]?.role === 'admin' && fresh.role !== 'admin') {
      const { rows } = await query(env, `SELECT COUNT(*) AS n FROM group_members WHERE group_id=? AND role='admin'`, [g.id])
      if (Number(rows[0]?.n || 0) <= 1) return errorResponse('cannot demote the only group admin', 400)
    }
    await query(env, `INSERT INTO group_members (group_id, user_id, role) VALUES (?,?,?) ON CONFLICT (group_id, user_id) DO UPDATE SET role=excluded.role`, [g.id, t.rows[0].id, role])
    await audit(env, fresh, 'group_member_added', g.id, { username: uname, role })
    return jsonResponse({ ok: true, username: uname, role })
  }

  // POST /api/groups/:slug/role (group or system admin) — promote/demote.
  if (sub === 'role' && method === 'POST') {
    const fresh = await requireMember(env, user)
    const g = await getGroup(env, slug)
    if (!g) return errorResponse('group not found', 404)
    const actorRole = await myGroupRole(env, g.id, fresh.id)
    const canManage = fresh.role === 'admin' || actorRole === 'admin' || hasCap(fresh, 'manage_groups')
    if (!canManage) return errorResponse('group admin required', 403)
    const body = await readJson(request)
    const uname = String(body.username || '').trim().toLowerCase()
    const nextRole = body.role === 'admin' ? 'admin' : 'member'
    if (!uname) return errorResponse('username required', 400)
    const t = await query(env, 'SELECT id, username FROM users WHERE username=? AND active=1', [uname])
    if (!t.rows[0]) return errorResponse('user not found', 404)
    // Guard: group admins cannot demote the last group admin (the system
    // admin may — they appointed them and can re-appoint later).
    if (nextRole === 'member' && fresh.role !== 'admin') {
      const cur = await myGroupRole(env, g.id, t.rows[0].id)
      if (cur === 'admin') {
        const { rows } = await query(env, `SELECT COUNT(*) AS n FROM group_members WHERE group_id=? AND role='admin'`, [g.id])
        if (Number(rows[0]?.n || 0) <= 1) return errorResponse('cannot demote the only group admin', 400)
      }
    }
    await query(env, `INSERT INTO group_members (group_id, user_id, role) VALUES (?,?,?) ON CONFLICT (group_id, user_id) DO UPDATE SET role=excluded.role`, [g.id, t.rows[0].id, nextRole])
    await audit(env, fresh, nextRole === 'admin' ? 'group_member_promoted' : 'group_member_demoted', g.id, { username: uname })
    return jsonResponse({ ok: true, username: uname, role: nextRole })
  }

  // DELETE /api/groups/:slug/members/:username (group or system admin) — remove a member.
  const mm = sub && sub.match(/^members\/([^/]+)$/)
  if (mm && method === 'DELETE') {
    const fresh = await requireMember(env, user)
    const g = await getGroup(env, slug)
    if (!g) return errorResponse('group not found', 404)
    const actorRole = await myGroupRole(env, g.id, fresh.id)
    if (fresh.role !== 'admin' && actorRole !== 'admin' && !hasCap(fresh, 'manage_groups')) return errorResponse('group admin required', 403)
    const uname = String(decodeURIComponent(mm[1])).trim().toLowerCase()
    const target = await query(env, 'SELECT id, role FROM group_members WHERE group_id=? AND user_id=(SELECT id FROM users WHERE username=?)', [g.id, uname])
    if (!target.rows[0]) return errorResponse('member not found', 404)
    if (target.rows[0].role === 'admin') {
      const { rows } = await query(env, `SELECT COUNT(*) AS n FROM group_members WHERE group_id=? AND role='admin'`, [g.id])
      if (Number(rows[0]?.n || 0) <= 1) return errorResponse('cannot remove the only group admin — appoint another admin first', 400)
    }
    await query(env, 'DELETE FROM group_members WHERE group_id=? AND user_id=?', [g.id, target.rows[0].id])
    await audit(env, fresh, 'group_member_removed', g.id, { username: uname })
    return jsonResponse({ ok: true, removed: uname })
  }

  // PATCH /api/groups/:slug/settings — WhatsApp-style group settings.
  if (sub === 'settings' && method === 'PATCH') {
    const fresh = await requireMember(env, user)
    const g = await getGroup(env, slug)
    if (!g) return errorResponse('group not found', 404)
    const actorRole = await myGroupRole(env, g.id, fresh.id)
    const isAdmin = fresh.role === 'admin' || actorRole === 'admin' || hasCap(fresh, 'manage_groups')
    const canEditInfo = !!g.allow_member_edit_info
    if (!isAdmin && !canEditInfo) return errorResponse('group admin required', 403)

    const body = await readJson(request)
    // A member who has been granted "edit group info" may change only the
    // public name/description. Membership, invites, moderation and permissions
    // remain administrator-controlled.
    if (!isAdmin) {
      const allowed = new Set(['name', 'description'])
      if (Object.keys(body).some(key => !allowed.has(key))) return errorResponse('members can edit only the group name and description', 403)
    }
    const sets = [], vals = []
    // Renaming is not only a groups-row change: users.group_name is the label
    // every member carries, and the map keys saved areas by it. Leaving it on
    // the old name split the congregation and dropped its members back to the
    // default centre after a rename.
    let renamedFrom = null
    let nextName = null
    if (body.name !== undefined) {
      const name = String(body.name).trim().slice(0, 80)
      if (name.length < 2) return errorResponse('group name required', 400)
      nextName = name
      if (name !== g.name) {
        const taken = await query(env, 'SELECT id FROM groups WHERE lower(name)=lower(?) AND id<>? LIMIT 1', [name, g.id])
        if (taken.rows[0]) return errorResponse('a group with that name already exists', 409)
        renamedFrom = g.name
      }
      sets.push('name=?'); vals.push(name)
    }
    if (body.description !== undefined) {
      sets.push('description=?'); vals.push(String(body.description).trim().slice(0, 300))
    }
    // The group photo and chat background are identity, not copy: only the
    // creator/group admins may set them, never a member granted "edit info".
    for (const field of ['avatar_key', 'chat_background_key']) {
      if (body[field] === undefined) continue
      if (!isAdmin) return errorResponse('only group admins can change the group photo and chat background', 403)
      const key = String(body[field] || '').trim()
      if (key && !isReadableKey(key)) return errorResponse(`${field} must be an uploaded image`, 400)
      sets.push(`${field}=?`); vals.push(key || null)
    }
    if (body.community !== undefined) {
      sets.push('community=?'); vals.push(String(body.community).trim().slice(0, 80))
    }
    if (body.invite_only !== undefined) {
      sets.push('invite_only=?'); vals.push(body.invite_only ? 1 : 0)
    }
    // Location for registration auto-assignment (0006): the system admin maps
    // each congregation's physical position; new signups near these coords
    // join that congregation automatically (auth.js → geo.js reads these live).
    if (body.lat !== undefined || body.lng !== undefined || body.location_label !== undefined || body.location_radius !== undefined) {
      if (!isAdmin) return errorResponse('only admins can change the group location', 403)
      // '' or null clears the location, so an admin can unlink a group from a
      // wrong area instead of being stuck with the old coordinates.
      if (body.lat !== undefined) {
        if (body.lat === null || body.lat === '') { sets.push('lat=?'); vals.push(null) }
        else {
          const lat = Number(body.lat)
          if (!Number.isFinite(lat) || lat < -90 || lat > 90) return errorResponse('lat must be between -90 and 90', 400)
          sets.push('lat=?'); vals.push(lat)
        }
      }
      if (body.lng !== undefined) {
        if (body.lng === null || body.lng === '') { sets.push('lng=?'); vals.push(null) }
        else {
          const lng = Number(body.lng)
          if (!Number.isFinite(lng) || lng < -180 || lng > 180) return errorResponse('lng must be between -180 and 180', 400)
          sets.push('lng=?'); vals.push(lng)
        }
      }
      if (body.location_label !== undefined) {
        sets.push('location_label=?'); vals.push(String(body.location_label).trim().slice(0, 80))
      }
      // How far a signup may be from the centre and still join this group.
      // Bounded so a typo cannot claim the whole county or collapse to a dot.
      if (body.location_radius !== undefined) {
        const radius = Number(body.location_radius)
        if (!Number.isFinite(radius) || radius < 50 || radius > 10000) return errorResponse('area radius must be between 50 and 10000 metres', 400)
        sets.push('location_radius=?'); vals.push(Math.round(radius))
      }
    }
    // The meeting time sits with the location: both are what a member needs
    // before travelling, and both are public, so the system admin owns them.
    if (body.meeting_time !== undefined) {
      if (!isAdmin) return errorResponse('only admins can change the group meeting details', 403)
      sets.push('meeting_time=?'); vals.push(String(body.meeting_time || '').trim().slice(0, 120))
    }
    const boolFields = [
      ['allow_member_edit_info', 'allow_member_edit_info'],
      ['allow_member_send', 'allow_member_send'],
      ['allow_member_add', 'allow_member_add'],
      ['allow_member_invite', 'allow_member_invite'],
      ['approve_new_members', 'approve_new_members'],
      ['send_message_history', 'send_message_history'],
    ]
    for (const [input, column] of boolFields) {
      if (body[input] !== undefined) {
        sets.push(column + '=?')
        vals.push(body[input] ? 1 : 0)
      }
    }
    if (!sets.length) return errorResponse('nothing to update', 400)
    vals.push(g.id)
    await query(env, `UPDATE groups SET ${sets.join(', ')} WHERE id=?`, vals)
    if (renamedFrom && nextName) {
      await query(env, 'UPDATE users SET group_name=? WHERE group_name=?', [nextName, renamedFrom])
    }
    await audit(env, fresh, 'group_settings_updated', g.id, { slug: g.slug, changes: Object.keys(body) })
    const updated = await query(env, 'SELECT id, slug, name, description, community, invite_only, allow_member_edit_info, allow_member_send, allow_member_add, allow_member_invite, approve_new_members, send_message_history, invite_token, lat, lng, location_label, location_radius, meeting_time, avatar_key, chat_background_key, created_by FROM groups WHERE id=?', [g.id])
    return jsonResponse({ ok: true, group: updated.rows[0] })
  }

  // POST /api/groups/:slug/invite-link — create/reset a group invite token.
  if (sub === 'invite-link' && method === 'POST') {
    const fresh = await requireMember(env, user)
    const g = await getGroup(env, slug)
    if (!g) return errorResponse('group not found', 404)
    const actorRole = await myGroupRole(env, g.id, fresh.id)
    const canManage = fresh.role === 'admin' || actorRole === 'admin' || hasCap(fresh, 'manage_groups')
    if (!canManage && !g.allow_member_invite) return errorResponse('only group admins can create invite links', 403)
    const token = crypto.randomUUID().replace(/-/g, '')
    await query(env, 'UPDATE groups SET invite_token=? WHERE id=?', [token, g.id])
    return jsonResponse({ ok: true, token, invite_path: `/groups/invite/${token}`, reset: true })
  }

  // GET /api/groups/invite/:token — resolve an invite token.
  if (path.match(/^\/api\/groups\/invite\/[^/]+$/) && method === 'GET') {
    const token = decodeURIComponent(path.split('/').pop() || '')
    const r = await query(env, 'SELECT id, slug, name, description, community, member_count FROM (SELECT g.id, g.slug, g.name, g.description, g.community, COUNT(gm.user_id) AS member_count FROM groups g LEFT JOIN group_members gm ON gm.group_id=g.id WHERE g.invite_token=? GROUP BY g.id)', [token])
    if (!r.rows[0]) return errorResponse('invite link is invalid or expired', 404)
    return jsonResponse({ group: r.rows[0] })
  }

  // POST /api/groups/invite/:token/join — join through an invite link.
  if (path.match(/^\/api\/groups\/invite\/[^/]+\/join$/) && method === 'POST') {
    const fresh = await requireMember(env, user)
    const token = decodeURIComponent(path.split('/')[4] || '')
    const r = await query(env, 'SELECT id, invite_only, approve_new_members FROM groups WHERE invite_token=?', [token])
    if (!r.rows[0]) return errorResponse('invite link is invalid or expired', 404)
    if (r.rows[0].approve_new_members) {
      await query(env, 'INSERT INTO group_invites (id, group_id, invited_username, invited_user_id, inviter_id, status, created_at) VALUES (?,?,?,?,?,\'pending\',?)', [uuid(), r.rows[0].id, fresh.username, fresh.id, fresh.id, new Date().toISOString()])
      return jsonResponse({ ok: true, status: 'pending' }, 201)
    }
    await query(env, "INSERT INTO group_members (group_id, user_id, role) VALUES (?,?,'member') ON CONFLICT DO NOTHING", [r.rows[0].id, fresh.id])
    return jsonResponse({ ok: true, status: 'joined' }, 201)
  }

  // DELETE /api/groups/:slug — system admin, or "manage_communities" leader.
  // Cascade: memberships, invites and every user's group_name must not keep
  // referencing a group that no longer exists (ghost groups on profiles).
  if (!sub && method === 'DELETE') {
    const fresh = await requireMember(env, user)
    if (fresh.role !== 'admin' && !hasCap(fresh, 'manage_communities')) return errorResponse('community management is granted by the admin', 403)
    const g = await getGroup(env, slug)
    if (!g) return errorResponse('group not found', 404)
    const fallback = 'Harvest Central'
    await query(env, 'DELETE FROM group_members WHERE group_id=?', [g.id])
    await query(env, 'DELETE FROM group_invites WHERE group_id=?', [g.id])
    // Move members whose profile congregation was this group to the fallback
    // congregation (if it exists), else clear to empty.
    try {
      const fb = await query(env, 'SELECT id FROM groups WHERE name=?', [fallback])
      if (fb.rows[0] && fb.rows[0].id !== g.id) {
        await query(env, 'UPDATE users SET group_name=? WHERE group_name=?', [fallback, g.name])
      } else {
        await query(env, 'UPDATE users SET group_name=\'\' WHERE group_name=?', [g.name])
      }
    } catch { /* group_name column issue must not block the delete */ }
    await query(env, 'DELETE FROM groups WHERE id=?', [g.id])
    await audit(env, fresh, 'group_deleted', g.id, { slug: g.slug, name: g.name })
    return jsonResponse({ ok: true, deleted: g.slug })
  }

  return null
}
