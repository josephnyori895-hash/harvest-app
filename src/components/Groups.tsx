import { lazy, Suspense, useState, useEffect, useCallback } from 'react'
import { useAuth } from '../state/auth'
import { showToast } from './Toast'
import { apiGet, presign, uploadToMinio } from '../lib/api'
import { useGrants } from '../lib/useGrants'

import ErrorMessage from './ErrorMessage'
import UnreadBadge from './UnreadBadge'
import { Icon } from '../ui'
const API = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '')
// Map code is only downloaded when an admin opens the picker.
const GroupLocationPicker = lazy(() => import('./GroupLocationPicker'))

function notifyGroupsChanged() { window.dispatchEvent(new Event('harvest:groups-changed')) }

function authHeaders() {
  const t = localStorage.getItem('harvest_token') || ''
  return t ? { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' }
}

// Small Groups — created by the system admin (or a leader granted
// "create_groups"), who appoints a group admin and chooses to stay (as admin
// or member) or not join at all. Group admins manage their members: approve
// requests, promote/demote, remove.
export default function Groups({ onOpenChat, onOpenUser }: { onOpenChat?: (slug: string, name: string) => void; onOpenUser?: (u: any) => void }) {
  const { isAdmin, username: viewerName } = useAuth()
  const grants = useGrants()
  const canCreate = isAdmin || grants.includes('create_groups')
  const [groups, setGroups] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [openSlug, setOpenSlug] = useState<string | null>(null)
  const [detail, setDetail] = useState<{ group: any; members: any[] } | null>(null)
  const [requests, setRequests] = useState<any[]>([])
  const [showCreate, setShowCreate] = useState(false)
  const [form, setForm] = useState({ name: '', description: '', admin_username: '', community: '' })
  // ── WhatsApp-style group settings (system admin) ──
  const [showSettings, setShowSettings] = useState(false)
  const [stForm, setStForm] = useState({ name: '', description: '', community: '', addOnly: false, allowMemberEditInfo: false, allowMemberSend: true, allowMemberAdd: false, allowMemberInvite: false, approveNewMembers: true, sendMessageHistory: false, lat: '', lng: '', location_label: '', radius: '400', meeting_time: '' })
  const [addUname, setAddUname] = useState('')
  const [addRole, setAddRole] = useState<'member' | 'admin'>('member')
  const [savingSettings, setSavingSettings] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  // The community is chosen from what already exists; a new name is a
  // deliberate second step, so a typo cannot quietly create another community.
  const [newCommunity, setNewCommunity] = useState(false)
  const [renamingCommunity, setRenamingCommunity] = useState(false)
  const [communityDraft, setCommunityDraft] = useState('')
  const [artBusy, setArtBusy] = useState('')
  const [unreadByGroup, setUnreadByGroup] = useState<Record<string, number>>({})
  const [groupQuery, setGroupQuery] = useState('')
  const communities = Array.from(new Set(groups.map(g => String(g.community || '').trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b))

  // Android hardware back should close an open group detail/settings screen
  // before the app-level navigator changes tabs.
  useEffect(() => {
    const onNestedBack = (event: Event) => {
      const detail = (event as CustomEvent<{ handled?: boolean }>).detail
      if (!openSlug || !detail) return
      detail.handled = true
      setOpenSlug(null)
      setDetail(null)
      setRequests([])
      setShowSettings(false)
    }
    window.addEventListener('harvest:nested-back', onNestedBack)
    return () => window.removeEventListener('harvest:nested-back', onNestedBack)
  }, [openSlug])

  // Live unread badge per group chat (polls while the screen is visible).
  useEffect(() => {
    let live = true
    const refreshUnread = async () => {
      if (!localStorage.getItem('harvest_token')) return
      try {
        const r = await fetch(`${API}/api/chat/conversations`, { headers: authHeaders() })
        if (!r.ok) return
        const d = await r.json()
        const next: Record<string, number> = {}
        ;(d.team_conversations || []).filter((x: any) => x.kind === 'group').forEach((x: any) => { next[String(x.slug)] = Number(x.unread) || 0 })
        if (live) setUnreadByGroup(next)
      } catch { /* keep last known counts */ }
    }
    void refreshUnread()
    // Unread badges are not a live ticker: 20 s keeps them current without
    // paying for an inbox scan every three seconds on every group screen.
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshUnread()
    }, 20000)
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void refreshUnread()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      live = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  const load = useCallback(() => {
    setLoading(true)
    // apiGet retries once on a dropped packet and carries a timeout, so a
    // flaky mobile connection does not become a permanent error screen.
    apiGet<{ groups: any[] }>('/api/groups')
      .then(d => { setGroups(Array.isArray(d.groups) ? d.groups : []) ; setError('') })
      .catch(e => setError(e?.message || 'Could not load groups'))
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => { load() }, [load])

  // Keep this screen in sync when groups change elsewhere (admin studio,
  // other tabs, settings saved in another instance).
  useEffect(() => {
    window.addEventListener('harvest:groups-changed', load)
    return () => window.removeEventListener('harvest:groups-changed', load)
  }, [load])

  const openDetail = async (slug: string) => {
    setBusy(`open_${slug}`)
    try {
      const r = await fetch(`${API}/api/groups/${encodeURIComponent(slug)}`, { headers: authHeaders() })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || 'Could not open group')
      setDetail({ group: d.group, members: d.members || [] })
      setRequests(d.requests || [])
      setOpenSlug(slug)
      setShowSettings(false)
      setStForm(f => ({ ...f, name: d.group.name, description: d.group.description || '', community: d.group.community || '', addOnly: !d.group.allow_member_add && !d.group.allow_member_invite }))
    } catch (e: any) { showToast(e?.message || 'Could not open group') } finally { setBusy('') }
  }

  const create = async () => {
    if (busy === 'create') return
    setBusy('create')
    try {
      const r = await fetch(`${API}/api/groups`, { method: 'POST', headers: authHeaders(), body: JSON.stringify(form) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || 'Could not create group')
      showToast(`Group "${form.name}" created`)
      setShowCreate(false); setForm({ name: '', description: '', admin_username: '', community: '' })
      load(); notifyGroupsChanged()
    } catch (e: any) { showToast(e?.message || 'Could not create group') } finally { setBusy('') }
  }

  const join = async (slug: string) => {
    setBusy(`join_${slug}`)
    try {
      const r = await fetch(`${API}/api/groups/${encodeURIComponent(slug)}/join`, { method: 'POST', headers: authHeaders() })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || 'Could not request to join')
      showToast(d.status === 'requested' ? 'Join request sent — waiting for a leader to approve' : 'Welcome to the group!')
      load()
      // Chat rails read /api/groups/mine — tell them membership changed.
      window.dispatchEvent(new Event('harvest:groups-changed'))
      if (openSlug === slug) void openDetail(slug)
    } catch (e: any) { showToast(e?.message || 'Could not join') } finally { setBusy('') }
  }

  const leave = async (slug: string) => {
    setBusy(`leave_${slug}`)
    try {
      const r = await fetch(`${API}/api/groups/${encodeURIComponent(slug)}/leave`, { method: 'POST', headers: authHeaders() })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || 'Could not leave')
      showToast('You left the group')
      setOpenSlug(null); setDetail(null); load(); notifyGroupsChanged()
    } catch (e: any) { showToast(e?.message || 'Could not leave') } finally { setBusy('') }
  }

  const decideRequest = async (slug: string, reqId: string, approve: boolean) => {
    setBusy(`req_${reqId}`)
    try {
      const r = await fetch(`${API}/api/groups/${encodeURIComponent(slug)}/requests/${reqId}`, { method: 'POST', headers: authHeaders(), body: JSON.stringify({ approve }) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || 'Could not update request')
      showToast(approve ? 'Member approved' : 'Request rejected')
      void openDetail(slug); notifyGroupsChanged()
    } catch (e: any) { showToast(e?.message || 'Could not update request') } finally { setBusy('') }
  }

  const setRole = async (slug: string, username: string, role: 'admin' | 'member') => {
    setBusy(`role_${slug}_${username}`)
    try {
      const r = await fetch(`${API}/api/groups/${encodeURIComponent(slug)}/members/${encodeURIComponent(username)}/role`, { method: 'POST', headers: authHeaders(), body: JSON.stringify({ role }) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || 'Could not change role')
      showToast(role === 'admin' ? `${username} is now a group admin` : `${username} is now a member`, 'success')
      void openDetail(slug); notifyGroupsChanged()
    } catch (e: any) { showToast(e?.message || 'Could not change role') } finally { setBusy('') }
  }

  const removeMember = async (slug: string, username: string) => {
    setBusy(`rm_${slug}_${username}`)
    try {
      const r = await fetch(`${API}/api/groups/${encodeURIComponent(slug)}/members/${encodeURIComponent(username)}`, { method: 'DELETE', headers: authHeaders() })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || 'Could not remove member')
      showToast(`${username} removed`)
      void openDetail(slug); notifyGroupsChanged()
    } catch (e: any) { showToast(e?.message || 'Could not remove member') } finally { setBusy('') }
  }

  const addMemberDirect = async () => {
    if (!addUname.trim()) return
    setBusy('add_member')
    try {
      const r = await fetch(`${API}/api/groups/${encodeURIComponent(openSlug || '')}/members`, { method: 'POST', headers: authHeaders(), body: JSON.stringify({ username: addUname.trim(), role: addRole }) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || 'Could not add member')
      showToast(`${addUname.trim()} added`, 'success')
      setAddUname('')
      void openDetail(openSlug || ''); notifyGroupsChanged()
    } catch (e: any) { showToast(e?.message || 'Could not add member') } finally { setBusy('') }
  }

  const saveSettings = async () => {
    if (!detail?.group || savingSettings) return
    setSavingSettings(true)
    try {
      // The worker reads snake_case; map the camelCase form keys across.
      // The location fields power registration auto-assignment (system admin only).
      const body: Record<string, unknown> = {
        name: stForm.name,
        description: stForm.description,
        community: stForm.community,
        invite_only: stForm.addOnly,
        allow_member_edit_info: stForm.allowMemberEditInfo,
        allow_member_send: stForm.allowMemberSend,
        allow_member_add: stForm.allowMemberAdd,
        allow_member_invite: stForm.allowMemberInvite,
        approve_new_members: stForm.approveNewMembers,
        send_message_history: stForm.sendMessageHistory,
      }
      if (isAdmin) {
        const latText = stForm.lat.trim()
        const lngText = stForm.lng.trim()
        if ((latText && !Number.isFinite(Number(latText))) || (lngText && !Number.isFinite(Number(lngText)))) {
          throw new Error('Latitude and longitude must be numbers, e.g. -0.4197 and 36.9475')
        }
        if (Boolean(latText) !== Boolean(lngText)) {
          throw new Error('Enter both latitude and longitude, or leave both empty to unlink the area')
        }
        // Blank means "no area" — send null so the worker clears it instead of
        // silently keeping the previous coordinates.
        body.lat = latText === '' ? null : Number(latText)
        body.lng = lngText === '' ? null : Number(lngText)
        body.location_label = stForm.location_label
        // Shown on the Map screen next to this group's directions.
        body.meeting_time = stForm.meeting_time.trim()
        // Radius only matters with a centre; blank falls back to 400 m.
        const radius = stForm.radius.trim() === '' ? 400 : Number(stForm.radius)
        if (!Number.isFinite(radius) || radius < 50 || radius > 10000) {
          throw new Error('Area radius must be between 50 and 10,000 metres')
        }
        body.location_radius = Math.round(radius)
      }
      const r = await fetch(`${API}/api/groups/${encodeURIComponent(openSlug || '')}/settings`, { method: 'PATCH', headers: authHeaders(), body: JSON.stringify(body) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || 'Could not save settings')
      showToast('Group settings saved ✓')
      setShowSettings(false); notifyGroupsChanged()
      void openDetail(openSlug || '')
      load()
      // Renames/description changes must reach every group picker.
      window.dispatchEvent(new Event('harvest:groups-changed'))
    } catch (e: any) { showToast(e?.message || 'Could not save settings') } finally { setSavingSettings(false); setBusy('') }
  }

  // Rename a community label on every group at once. Moving a single group to
  // another community is the select above; this is the deliberate bulk rename.
  const renameCommunity = async () => {
    const from = stForm.community.trim()
    const to = communityDraft.trim()
    if (!from) return showToast('Choose a community first')
    if (to.length < 2) return showToast('Enter the new community name')
    setBusy('community')
    try {
      const r = await fetch(`${API}/api/groups/communities/rename`, { method: 'POST', headers: authHeaders(), body: JSON.stringify({ from, to }) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || 'Could not rename community')
      setStForm(f => ({ ...f, community: to }))
      setRenamingCommunity(false)
      setCommunityDraft('')
      showToast(`Renamed for ${d.renamed} group${d.renamed === 1 ? '' : 's'} ✓`)
      notifyGroupsChanged()
      void refreshDetail()
      load()
    } catch (e: any) { showToast(e?.message || 'Could not rename community') } finally { setBusy('') }
  }

  // Group photo + chat background. The creator/group admin uploads directly to
  // R2 (same 'avatar' media type as member photos), then saves the key.
  // Refresh the open group without closing the settings panel (uploadGroupArt
  // used to call openDetail, which hid the panel after the first upload).
  const refreshDetail = async () => {
    if (!openSlug) return
    try {
      const r = await fetch(`${API}/api/groups/${encodeURIComponent(openSlug)}`, { headers: authHeaders() })
      const d = await r.json().catch(() => ({}))
      if (r.ok) { setDetail({ group: d.group, members: d.members || [] }); setRequests(d.requests || []) }
    } catch { /* keep the current view */ }
  }

  const uploadGroupArt = async (file: File | null | undefined, field: 'avatar_key' | 'chat_background_key') => {
    if (!file || !openSlug || artBusy) return
    setArtBusy(field)
    try {
      const pre = await presign({ type: 'avatar', contentType: file.type || 'image/jpeg', bytes: file.size, ext: (file.name.split('.').pop() || 'jpg').toLowerCase() })
      await uploadToMinio(pre.url, pre.fields || {}, file)
      const r = await fetch(`${API}/api/groups/${encodeURIComponent(openSlug)}/settings`, {
        method: 'PATCH', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: pre.key }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || 'Could not save the photo')
      showToast(field === 'avatar_key' ? 'Group photo updated' : 'Chat background updated', 'success')
      await refreshDetail()
      load()
    } catch (e: any) { showToast(e?.message || 'Could not upload the photo') } finally { setArtBusy('') }
  }

  const startSettings = () => {
    if (!detail) return
    const g = detail.group
    setStForm({ name: g.name, description: g.description || '', community: g.community || '', addOnly: !g.allow_member_add && !g.allow_member_invite, allowMemberEditInfo: !!g.allow_member_edit_info, allowMemberSend: !!g.allow_member_send, allowMemberAdd: !!g.allow_member_add, allowMemberInvite: !!g.allow_member_invite, approveNewMembers: !!g.approve_new_members, sendMessageHistory: !!g.send_message_history, lat: g.lat === null || g.lat === undefined ? '' : String(g.lat), lng: g.lng === null || g.lng === undefined ? '' : String(g.lng), location_label: g.location_label || '', radius: String(g.location_radius ?? 400), meeting_time: g.meeting_time || '' })
    setNewCommunity(false)
    setShowSettings(true)
  }

  const deleteGroup = async (slug: string, name: string) => {
    if (!window.confirm(`Delete "${name}"? This cannot be undone.`)) return
    setBusy(`del_${slug}`)
    try {
      const r = await fetch(`${API}/api/groups/${encodeURIComponent(slug)}`, { method: 'DELETE', headers: authHeaders() })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || 'Could not delete')
      showToast(`"${name}" deleted`)
      setOpenSlug(null); setDetail(null); load(); notifyGroupsChanged()
    } catch (e: any) { showToast(e?.message || 'Could not delete group') } finally { setBusy('') }
  }

  // Group avatar tints stay inside the logo palette — navy, gold and cream —
  // so a list of groups reads as one brand instead of six unrelated hues.
  const avatarTint = (name: string) => {
    const tints = [
      'from-accent-soft to-accent/25 text-accent-strong',
      'from-gold-soft to-gold/30 text-gold-strong',
      'from-surface-sunken to-line text-ink',
      'from-accent-wash to-accent-soft text-accent-strong',
      'from-gold-soft to-accent-wash text-gold-strong',
      'from-line to-surface-sunken text-ink-muted',
    ]
    let h = 0
    for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) % 997
    return tints[h % tints.length]
  }

  const filteredGroups = groups.filter(g => `${g.name || ''} ${g.description || ''} ${g.community || ''}`.toLowerCase().includes(groupQuery.trim().toLowerCase()))

  const GroupRow = ({ g }: { g: any }) => (
    <div className="w-full p-4 rounded-[22px] bg-surface-raised border border-line shadow-card hover:shadow-raised transition">
      <div className="flex items-center justify-between gap-3">
        <button type="button" onClick={() => openDetail(g.slug)} className="min-w-0 flex-1 text-left active:opacity-70">
          <div className="flex items-center gap-3">
            <div className={`w-11 h-11 shrink-0 rounded-2xl bg-gradient-to-br ${avatarTint(g.name)} flex items-center justify-center text-sm font-extrabold shadow-sm`}>{String(g.name).split(/\s+/).map((x: string) => x[0]).slice(0, 2).join('').toUpperCase()}</div>
            <div className="min-w-0">
              <p className="text-sm font-extrabold text-ink flex items-center gap-2 flex-wrap">
                {g.name}
                {g.is_group_admin && <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-accent text-white font-extrabold">ADMIN</span>}
                {g.joined && !g.is_group_admin && <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-accent-soft text-accent-strong font-extrabold">MEMBER</span>}
              </p>
              <p className="text-[10px] text-ink-subtle mt-0.5">{g.community ? `${g.community} · ` : ''}{g.member_count} member{g.member_count === 1 ? '' : 's'}</p>
            </div>
          </div>
          {g.description && <p className="text-[11px] text-ink-muted mt-2 leading-5">{g.description}</p>}
        </button>
        <div className="shrink-0 flex flex-col items-end gap-1.5">
          {g.joined && onOpenChat && (
            <button type="button" onClick={() => onOpenChat(g.slug, g.name)} className="relative px-3 py-1.5 rounded-full bg-accent text-white text-[10px] font-extrabold active:opacity-70 shadow-sm">
              <span className="inline-flex items-center gap-1"><Icon name="chat" size={12} /> Chat</span>
              {Number(unreadByGroup[g.slug]) > 0 && <UnreadBadge count={Number(unreadByGroup[g.slug])} className="absolute -right-1.5 -top-1.5" />}
            </button>
          )}
          {g.joined
            ? <button type="button" onClick={() => void leave(g.slug)} disabled={busy === `leave_${g.slug}`} className={`px-3 py-1.5 rounded-full text-[10px] font-extrabold border border-line bg-surface-sunken text-ink-muted ${busy === `leave_${g.slug}` ? 'opacity-50' : ''}`}>Leave</button>
            : g.my_request === 'pending'
              ? <span className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-[10px] font-extrabold bg-gold-soft text-gold-strong border border-gold"><Icon name="clock" size={11} /> Requested</span>
              : <button type="button" onClick={() => void join(g.slug)} disabled={busy === `join_${g.slug}`} className={`px-3 py-1.5 rounded-full text-[10px] font-extrabold bg-accent text-white shadow-sm ${busy === `join_${g.slug}` ? 'opacity-50' : ''}`}>Request</button>}
        </div>
      </div>
    </div>
  )

  if (openSlug) {
    const isGroupAdmin = detail?.members?.some(m => m.username === viewerName && m.role === 'admin')
    const canManage = isAdmin || isGroupAdmin
    const me = detail?.members?.find(m => m.username === viewerName)
    return (
      <div className="group-detail-screen flex h-full min-h-0 max-h-full min-w-0 flex-col overflow-hidden bg-surface text-ink pb-0">
        <div className="relative flex items-center gap-3 h-14 shrink-0 border-b border-line pl-3 pr-14 bg-surface/95 backdrop-blur z-10">
          <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-gradient-to-r from-transparent via-gold/30 to-transparent" />
          <button onClick={() => { setOpenSlug(null); setDetail(null); setShowSettings(false) }} className="grid h-10 w-10 place-items-center rounded-full text-accent-strong transition hover:bg-surface-sunken" aria-label="Back"><Icon name="arrow-left" size={20} /></button>
          <h1 className="font-extrabold text-sm truncate flex-1">{detail?.group?.name || '…'}</h1>
          {canManage && detail?.group && !showSettings && <button onClick={startSettings} className="grid h-10 w-10 place-items-center rounded-full text-ink-muted transition hover:bg-surface-sunken hover:text-ink" aria-label="Group settings" title="Group settings"><Icon name="pencil" size={18} /></button>}
        </div>
        {!detail ? <p className="text-ink-subtle text-sm text-center py-10">Loading…</p> : (
          <div className="group-detail-scroll min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden p-4 pb-[calc(1rem+var(--safe-area-inset-bottom,env(safe-area-inset-bottom)))] space-y-2">
            {showSettings && canManage ? (
              /* ── WhatsApp-style group settings panel ── */
              <div className="space-y-3">
                <div className="p-4 rounded-2xl bg-surface-raised border border-accent/25 space-y-3 shadow-card">
                  <p className="text-[10px] font-extrabold text-accent tracking-widest">ADMIN — GROUP SETTINGS</p>
                  <div className="rounded-xl border border-line bg-surface-sunken p-3">
                    <p className="text-[10px] font-extrabold text-ink-subtle tracking-widest">GROUP PHOTO & CHAT BACKGROUND</p>
                    <p className="mt-1 text-[11px] text-ink-muted">The photo appears on the group and in its chat. The background sits behind the conversation for everyone.</p>
                    <div className="mt-2 flex items-center gap-3">
                      <div className="grid h-14 w-14 shrink-0 place-items-center overflow-hidden rounded-full border border-line bg-surface text-2xs font-extrabold text-ink-muted">
                        {detail.group.avatar_url ? <img src={detail.group.avatar_url} alt="" className="h-full w-full object-cover" /> : 'PHOTO'}
                      </div>
                      <label className={`min-h-10 cursor-pointer rounded-full border border-line bg-surface px-3 py-2 text-2xs font-extrabold text-ink-muted ${artBusy === 'avatar_key' ? 'opacity-50' : ''}`}>
                        {artBusy === 'avatar_key' ? 'Uploading…' : detail.group.avatar_url ? 'Change photo' : 'Set photo'}
                        <input type="file" accept="image/*" className="sr-only" disabled={!!artBusy} onChange={e => void uploadGroupArt(e.target.files?.[0], 'avatar_key')} />
                      </label>
                    </div>
                    <div className="mt-3 flex items-center gap-3">
                      <div className="h-14 w-20 shrink-0 overflow-hidden rounded-lg border border-line bg-surface">
                        {detail.group.chat_background_url ? <img src={detail.group.chat_background_url} alt="" className="h-full w-full object-cover" /> : null}
                      </div>
                      <label className={`min-h-10 cursor-pointer rounded-full border border-line bg-surface px-3 py-2 text-2xs font-extrabold text-ink-muted ${artBusy === 'chat_background_key' ? 'opacity-50' : ''}`}>
                        {artBusy === 'chat_background_key' ? 'Uploading…' : detail.group.chat_background_url ? 'Change background' : 'Set chat background'}
                        <input type="file" accept="image/*" className="sr-only" disabled={!!artBusy} onChange={e => void uploadGroupArt(e.target.files?.[0], 'chat_background_key')} />
                      </label>
                    </div>
                  </div>
                  <div>
                    <label htmlFor="gst-name" className="block text-[10px] font-bold text-ink-muted mb-1">GROUP NAME</label>
                    <input id="gst-name" value={stForm.name} onChange={e => setStForm(f => ({ ...f, name: e.target.value }))} className="w-full bg-surface-sunken border border-line rounded-xl px-3 py-2.5 text-sm outline-none focus:border-accent" />
                  </div>
                  <div>
                    <label htmlFor="gst-desc" className="block text-[10px] font-bold text-ink-muted mb-1">DESCRIPTION</label>
                    <input id="gst-desc" value={stForm.description} onChange={e => setStForm(f => ({ ...f, description: e.target.value }))} placeholder="What this group is about" className="w-full bg-surface-sunken border border-line rounded-xl px-3 py-2.5 text-sm outline-none focus:border-accent" />
                  </div>
                  <div>
                    <label htmlFor="gst-com" className="block text-[10px] font-bold text-ink-muted mb-1">COMMUNITY (congregation)</label>
                    <select
                      id="gst-com"
                      value={newCommunity ? '__new__' : stForm.community}
                      onChange={e => {
                        const value = e.target.value
                        if (value === '__new__') { setNewCommunity(true); setStForm(f => ({ ...f, community: '' })) }
                        else { setNewCommunity(false); setStForm(f => ({ ...f, community: value })) }
                      }}
                      className="w-full bg-surface-sunken border border-line rounded-xl px-3 py-2.5 text-sm outline-none focus:border-accent"
                    >
                      <option value="">No community</option>
                      {communities.map(c => <option key={c} value={c}>{c}</option>)}
                      {stForm.community && !communities.includes(stForm.community) && <option value={stForm.community}>{stForm.community}</option>}
                      <option value="__new__">＋ New community…</option>
                    </select>
                    {newCommunity && (
                      <input
                        value={stForm.community}
                        onChange={e => setStForm(f => ({ ...f, community: e.target.value }))}
                        autoFocus
                        placeholder="Name the new community"
                        maxLength={80}
                        className="mt-2 w-full bg-surface-sunken border border-line rounded-xl px-3 py-2.5 text-sm outline-none focus:border-accent"
                      />
                    )}
                    <p className="mt-1 text-[10px] text-ink-muted">Pick an existing community so its groups stay together, or add a new one deliberately.</p>
                    {isAdmin && stForm.community && (
                      <div className="mt-2 rounded-xl border border-line bg-surface-sunken p-2">
                        {!renamingCommunity ? (
                          <button type="button" onClick={() => { setRenamingCommunity(true); setCommunityDraft(stForm.community) }} className="text-[10px] font-extrabold text-accent-strong underline">
                            Rename this community on all its groups
                          </button>
                        ) : (
                          <div className="space-y-2">
                            <input value={communityDraft} onChange={e => setCommunityDraft(e.target.value)} maxLength={80} autoFocus placeholder="New community name" className="w-full rounded-lg border border-line bg-surface px-2 py-1.5 text-xs outline-none focus:border-accent" />
                            <div className="flex gap-2">
                              <button type="button" disabled={busy === 'community'} onClick={() => void renameCommunity()} className="rounded-full bg-accent px-3 py-1.5 text-[10px] font-extrabold text-white disabled:opacity-50">{busy === 'community' ? 'Renaming…' : 'Rename'}</button>
                              <button type="button" onClick={() => { setRenamingCommunity(false); setCommunityDraft('') }} className="rounded-full border border-line bg-surface px-3 py-1.5 text-[10px] font-bold">Cancel</button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  {isAdmin && (
                    <div className="p-3 rounded-xl bg-accent-wash border border-accent-soft space-y-2">
                      <p className="inline-flex items-center gap-1 text-[10px] font-extrabold text-accent-strong tracking-widest"><Icon name="map" size={12} /> LOCATION & MEETING</p>
                      <p className="text-[11px] text-accent-strong/80">Where this group meets, and when. The Map screen gives directions here, and new members who sign up near these coordinates join this congregation automatically.</p>
                      <div>
                        <label htmlFor="gst-meeting" className="block text-[10px] font-bold text-ink-muted mb-1">MEETING DAY & TIME</label>
                        <input id="gst-meeting" value={stForm.meeting_time} onChange={e => setStForm(f => ({ ...f, meeting_time: e.target.value }))} placeholder="e.g. Sundays · 4:00pm" maxLength={120} className="w-full bg-white border border-line rounded-xl px-3 py-2.5 text-sm outline-none focus:border-accent" />
                        <p className="mt-1 text-[10px] text-ink-muted">Shown under the group name on the Map screen. Leave empty until the time is confirmed.</p>
                      </div>
                      <button type="button" onClick={() => setPickerOpen(true)} className="min-h-10 w-full rounded-xl border border-accent/40 bg-surface text-xs font-extrabold text-accent-strong">
                        Pick the area on a map
                      </button>
                      <div className="grid min-w-0 grid-cols-2 gap-2">
                        <div>
                          <label htmlFor="gst-lat" className="block text-[10px] font-bold text-ink-muted mb-1">LATITUDE</label>
                          <input id="gst-lat" inputMode="decimal" value={stForm.lat} onChange={e => setStForm(f => ({ ...f, lat: e.target.value }))} placeholder="-0.4197" className="w-full bg-white border border-line rounded-xl px-3 py-2.5 text-sm outline-none focus:border-accent" />
                        </div>
                        <div>
                          <label htmlFor="gst-lng" className="block text-[10px] font-bold text-ink-muted mb-1">LONGITUDE</label>
                          <input id="gst-lng" inputMode="decimal" value={stForm.lng} onChange={e => setStForm(f => ({ ...f, lng: e.target.value }))} placeholder="36.9475" className="w-full bg-white border border-line rounded-xl px-3 py-2.5 text-sm outline-none focus:border-accent" />
                        </div>
                      </div>
                      <div>
                        <label htmlFor="gst-loc" className="block text-[10px] font-bold text-ink-muted mb-1">AREA LABEL</label>
                        <input id="gst-loc" value={stForm.location_label} onChange={e => setStForm(f => ({ ...f, location_label: e.target.value }))} placeholder="e.g. Nyeri Town" className="w-full bg-white border border-line rounded-xl px-3 py-2.5 text-sm outline-none focus:border-accent" />
                      </div>
                      <div>
                        <label htmlFor="gst-radius" className="block text-[10px] font-bold text-ink-muted mb-1">AREA RADIUS (METRES)</label>
                        <div className="flex items-center gap-2">
                          <input id="gst-radius" type="number" min={50} max={10000} step={50} value={stForm.radius} onChange={e => setStForm(f => ({ ...f, radius: e.target.value }))} className="w-24 bg-white border border-line rounded-xl px-3 py-2.5 text-sm outline-none focus:border-accent" />
                          <input type="range" min={50} max={2000} step={50} value={Math.min(2000, Number(stForm.radius) || 400)} onChange={e => setStForm(f => ({ ...f, radius: e.target.value }))} aria-label="Area radius slider" className="min-w-0 flex-1 accent-accent" />
                        </div>
                        <p className="mt-1 text-[10px] text-ink-muted">How large this group's area is drawn on the map. 400 m is the default; the picker previews it.</p>
                      </div>
                    </div>
                  )}
                  <div className="space-y-2">
                    <p className="text-[10px] font-extrabold text-ink-subtle tracking-widest">GROUP PERMISSIONS</p>
                    {([
                      ['allowMemberEditInfo', 'Edit group settings', 'Members can change the group name and description.', stForm.allowMemberEditInfo],
                      ['allowMemberSend', 'Send new messages', 'Turn off for an announcements-only group.', stForm.allowMemberSend],
                      ['allowMemberAdd', 'Add other members', 'Allow ordinary members to add people directly.', stForm.allowMemberAdd],
                      ['allowMemberInvite', 'Invite via link', 'Allow ordinary members to create/share group invite links.', stForm.allowMemberInvite],
                      ['approveNewMembers', 'Approve new members', 'Join requests must be approved by a group admin.', stForm.approveNewMembers],
                      ['sendMessageHistory', 'Send message history', 'Allow message history to be shared with new members.', stForm.sendMessageHistory],
                    ] as const).map(([key, title, description, enabled]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setStForm(f => ({ ...f, [key]: !f[key] }))}
                        className="w-full flex items-center justify-between gap-3 p-3 rounded-xl bg-surface-sunken border border-line text-left"
                        role="switch"
                        aria-checked={enabled}
                      >
                        <span className="min-w-0">
                          <span className="block text-sm font-bold text-ink">{title}</span>
                          <span className="block text-[11px] text-ink-muted mt-0.5">{description}</span>
                        </span>
                        <span className={`shrink-0 w-11 h-6 rounded-full relative transition ${enabled ? 'bg-accent' : 'bg-accent-soft'}`}>
                          <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white shadow transition-all ${enabled ? 'left-[22px]' : 'left-0.5'}`} />
                        </span>
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => setStForm(f => ({ ...f, addOnly: !f.addOnly }))}
                      className="w-full flex items-center justify-between gap-3 p-3 rounded-xl bg-surface-sunken border border-line text-left"
                      role="switch" aria-checked={stForm.addOnly}
                    >
                      <span>
                        <span className="block text-sm font-bold text-ink">Admin-only membership</span>
                        <span className="block text-[11px] text-ink-muted mt-0.5">{stForm.addOnly ? 'ON — members cannot request to join; admins add them.' : 'OFF — members can request to join.'}</span>
                      </span>
                      <span className={`shrink-0 w-11 h-6 rounded-full relative transition ${stForm.addOnly ? 'bg-accent' : 'bg-accent-soft'}`}>
                        <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white shadow transition-all ${stForm.addOnly ? 'left-[22px]' : 'left-0.5'}`} />
                      </span>
                    </button>
                  </div>
                  <div className="flex gap-2">
                    <button disabled={savingSettings} onClick={() => void saveSettings()} className="flex-1 py-2.5 rounded-xl bg-accent text-white text-xs font-bold disabled:opacity-50 shadow-sm"><span className="inline-flex items-center gap-1.5"><Icon name="check" size={13} />{savingSettings ? 'Saving…' : 'Save settings'}</span></button>
                    <button onClick={() => setShowSettings(false)} className="px-4 py-2.5 rounded-xl bg-surface-sunken text-ink-muted text-xs font-bold">Cancel</button>
                  </div>
                </div>
                <div className="p-4 rounded-2xl bg-surface-raised border border-line space-y-2 shadow-card">
                  <p className="text-[10px] font-extrabold text-accent tracking-widest">ADD MEMBER DIRECTLY</p>
                  <div className="flex gap-2">
                    <input value={addUname} onChange={e => setAddUname(e.target.value)} placeholder="username" autoCapitalize="none" className="min-w-0 flex-1 bg-surface-sunken border border-line rounded-xl px-3 py-2.5 text-sm outline-none focus:border-accent" />
                    <button disabled={busy === 'add_member' || !addUname.trim()} onClick={() => void addMemberDirect()} className="px-3 rounded-xl bg-accent text-white text-xs font-bold disabled:opacity-50">Add</button>
                  </div>
                  <div className="flex gap-2">
                    {(['member', 'admin'] as const).map(r => (
                      <button key={r} onClick={() => setAddRole(r)} className={`px-3 py-1.5 rounded-full text-[10px] font-extrabold ${addRole === r ? 'bg-accent text-white' : 'bg-surface-sunken text-ink-muted'}`}>{r === 'admin' ? 'As group admin' : 'As member'}</button>
                    ))}
                  </div>
                </div>
                {isAdmin && (
                <button
                  disabled={busy === `del_${detail.group.slug}`}
                  onClick={() => void deleteGroup(detail.group.slug, detail.group.name)}
                  className="w-full py-2.5 rounded-xl bg-danger-soft border border-danger/30 text-danger text-xs font-bold disabled:opacity-50"
                >
                  {busy === `del_${detail.group.slug}` ? 'Deleting…' : '🗑 Delete this group'}
                </button>
                )}
              </div>
            ) : (
              <>
            {detail.group.description && <p className="text-xs text-ink-muted pb-1 leading-5">{detail.group.description}</p>}

            {me && onOpenChat && (
              <button onClick={() => onOpenChat(detail.group.slug, detail.group.name)} className="w-full py-3 rounded-2xl bg-accent text-white text-xs font-bold active:opacity-70 mb-2 shadow-sm"><span className="flex items-center justify-center gap-2"><Icon name="chat" size={14} /> Open group chat <UnreadBadge count={Number(unreadByGroup[detail.group.slug])} /></span></button>
            )}

            {canManage && requests.length > 0 && (
              <div className="p-3 rounded-xl bg-surface-raised border border-gold/60 mb-2 shadow-card">
                <p className="text-[10px] font-extrabold text-gold-strong mb-2 tracking-widest">JOIN REQUESTS ({requests.length})</p>
                {requests.map(q => (
                  <div key={q.id} className="flex items-center gap-2 py-1.5">
                    <div className="min-w-0 flex-1"><p className="text-sm font-semibold truncate">{q.name || q.username}</p><p className="text-[10px] text-ink-subtle">@{q.username}</p></div>
                    <button disabled={busy === `req_${q.id}`} onClick={() => void decideRequest(detail.group.slug, q.id, true)} className="px-3 py-1.5 rounded-full bg-accent text-white text-[10px] font-bold disabled:opacity-50">Approve</button>
                    <button disabled={busy === `req_${q.id}`} onClick={() => void decideRequest(detail.group.slug, q.id, false)} className="px-3 py-1.5 rounded-full bg-surface-sunken text-ink-muted text-[10px] font-bold disabled:opacity-50">Reject</button>
                  </div>
                ))}
              </div>
            )}

            {canManage && (
              <div className="p-3 rounded-xl bg-surface-raised border border-line shadow-card">
                <p className="text-[10px] font-extrabold text-ink-subtle tracking-widest mb-2">GROUP PERMISSIONS</p>
                <div className="grid grid-cols-2 gap-2 text-[10px]">
                  <span className="text-ink-muted">{detail.group.allow_member_send ? '✓ Everyone can message' : '✓ Admins only can message'}</span>
                  <span className="text-ink-muted">{detail.group.allow_member_add ? '✓ Members can add people' : '✓ Admins add people'}</span>
                  <span className="text-ink-muted">{detail.group.approve_new_members ? '✓ Join requests approved' : '✓ Open joining'}</span>
                  <span className="text-ink-muted">{detail.group.allow_member_edit_info ? '✓ Members can edit info' : '✓ Admins edit info'}</span>
                </div>
              </div>
            )}

            <p className="text-[10px] uppercase tracking-widest text-ink-subtle font-bold pt-1">Members ({detail.members.length})</p>
            {detail.members.map(u => (
              <div key={u.username} className="w-full flex items-center gap-3 p-3 rounded-2xl bg-surface-raised border border-line shadow-card">
                <button type="button" onClick={() => onOpenUser?.({ id: u.id, username: u.username, name: u.name || u.username, group_name: u.group_name, verified: Boolean(u.verified), role: u.role })} className="min-w-0 flex-1 flex items-center gap-3 p-1 text-left active:opacity-70" aria-label={`Open ${u.name || u.username}'s profile`}>
                  <div className={`w-10 h-10 shrink-0 rounded-full bg-gradient-to-br ${avatarTint(u.name || u.username)} flex items-center justify-center text-xs font-extrabold`}>{String(u.name || u.username)[0].toUpperCase()}</div>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold truncate">{u.name || u.username}{u.username === viewerName ? ' (you)' : ''} {u.role === 'admin' && <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-accent text-white font-extrabold ml-1">ADMIN</span>}</p>
                    <p className="text-[11px] text-ink-subtle truncate">@{u.username}</p>
                  </div>
                </button>
                {canManage && u.username !== viewerName && (
                  <div className="flex gap-1.5 shrink-0">
                    <button disabled={busy.startsWith(`role_${detail.group.slug}_`)} onClick={() => void setRole(detail.group.slug, u.username, u.role === 'admin' ? 'member' : 'admin')} className="px-2.5 py-1.5 rounded-full bg-surface-sunken text-accent-strong text-[10px] font-bold disabled:opacity-50">{u.role === 'admin' ? 'Make member' : 'Make admin'}</button>
                    <button disabled={busy.startsWith(`rm_${detail.group.slug}_`)} onClick={() => void removeMember(detail.group.slug, u.username)} className="px-2.5 py-1.5 rounded-full bg-danger-soft border border-danger/30 text-danger text-[10px] font-bold disabled:opacity-50">Remove</button>
                  </div>
                )}
              </div>
            ))}
            {detail.members.length === 0 && <p className="text-sm text-ink-subtle text-center py-8">No members yet.</p>}

            <div className="pt-3">
              {me
                ? <button onClick={() => void leave(detail.group.slug)} disabled={busy === `leave_${detail.group.slug}`} className="w-full py-3 rounded-2xl border border-line bg-surface-raised text-ink-muted text-xs font-bold disabled:opacity-50">Leave this group{me.role === 'admin' ? ' (appoint another admin first if you are the only one)' : ''}</button>
                : <button onClick={() => void join(detail.group.slug)} disabled={busy === `join_${detail.group.slug}`} className="w-full py-3 rounded-2xl bg-accent text-white text-xs font-bold disabled:opacity-50 shadow-sm">Request to join</button>}
            </div>
              </>
            )}
          </div>
        )}
        {pickerOpen && (
          <Suspense fallback={null}>
            <GroupLocationPicker
              initialLat={stForm.lat}
              initialLng={stForm.lng}
              initialRadius={stForm.radius}
              groupName={stForm.name}
              onClose={() => setPickerOpen(false)}
              onPick={(lat, lng, radius) => {
                setStForm(f => ({ ...f, lat, lng, radius: String(radius) }))
                setPickerOpen(false)
                showToast('Area selected — save settings to apply it', 'success')
              }}
            />
          </Suspense>
        )}
      </div>
    )
  }

  return (
    <div className="min-h-[70vh] bg-surface text-ink pb-8">
      <div className="px-4 pt-5 pb-4 bg-gradient-to-br from-accent-strong via-accent-strong to-accent text-white">
        <div className="flex items-end justify-between">
          <div>
            <p className="text-[10px] uppercase tracking-[0.18em] text-gold font-bold">Harvest Family</p>
            <h1 className="text-2xl font-extrabold">Groups</h1>
            <p className="text-xs text-white/70 mt-1">Fellowship in small groups across Nyeri.</p>
          </div>
          {canCreate && <button onClick={() => setShowCreate(s => !s)} className="px-4 py-2 rounded-full bg-white text-accent-strong text-xs font-extrabold shadow-sm">{showCreate ? 'Close' : '+ New'}</button>}
        </div>
        {(() => { const joined = groups.filter((g: any) => g.joined).length; return groups.length > 0 ? (
          <div className="mt-4 flex gap-2">
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/15 border border-white/25 text-[11px] font-bold"><Icon name="users" size={12} /> {groups.length} groups</span>
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/15 border border-white/25 text-[11px] font-bold"><Icon name="check" size={12} /> {joined} joined</span>
          </div>
        ) : null })()}
      </div>

      <div className="p-4 space-y-4">
        {error && <ErrorMessage message={error} kind="network" action={<button type="button" onClick={() => void load()} className="rounded-full bg-white px-3 py-1.5 text-[10px] font-extrabold text-black">Retry</button>} />}

        {canCreate && showCreate && (
          <div className="p-4 rounded-2xl bg-surface-raised border border-accent/25 space-y-2 shadow-card">
            <p className="text-[10px] font-extrabold text-accent tracking-widest">NEW GROUP</p>
            <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="Group name (e.g. Young Couples)" className="w-full bg-surface-sunken border border-line rounded-xl px-3 py-2.5 text-sm outline-none focus:border-accent" />
            <input value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} placeholder="Description (optional)" className="w-full bg-surface-sunken border border-line rounded-xl px-3 py-2.5 text-sm outline-none focus:border-accent" />
            <input value={form.admin_username} onChange={e => setForm(f => ({ ...f, admin_username: e.target.value }))} placeholder="Group admin username (e.g. pst.grace)" autoCapitalize="none" className="w-full bg-surface-sunken border border-line rounded-xl px-3 py-2.5 text-sm outline-none focus:border-accent" />
            <input value={form.community} onChange={e => setForm(f => ({ ...f, community: e.target.value }))} list="group-community-options" placeholder="Community (e.g. Harvest Central)" className="w-full bg-surface-sunken border border-line rounded-xl px-3 py-2.5 text-sm outline-none focus:border-accent" />
            <datalist id="group-community-options">{communities.map(c => <option key={c} value={c} />)}</datalist>
            <p className="text-[10px] text-ink-subtle">A community hosts 3–10 groups.</p>
            <div className="p-3 rounded-xl bg-gold-soft border border-gold">
              <p className="text-[11px] font-extrabold text-gold-strong">CREATOR ADMIN</p>
              <p className="text-[11px] text-ink-muted mt-1">You will automatically become a group admin. You can add other admins later from Group Settings.</p>
            </div>
            <button disabled={busy === 'create' || !form.name.trim()} onClick={() => void create()} className="w-full py-2.5 rounded-xl bg-accent text-white text-xs font-bold disabled:opacity-50 shadow-sm">Create group</button>
          </div>
        )}

        {loading ? (
          <div role="status" aria-live="polite" className="rounded-2xl border border-line bg-surface-raised px-4 py-6 text-center">
            <div className="mx-auto w-7 h-7 rounded-full border-2 border-line border-t-accent animate-spin" aria-hidden="true" />
            <p className="mt-3 text-xs font-semibold text-ink-subtle">Loading groups…</p>
          </div>
        ) : groups.length === 0 ? (
          <div className="rounded-3xl border border-line bg-surface-raised px-5 py-10 text-center">
            <div className="mx-auto grid h-14 w-14 place-items-center rounded-2xl bg-surface-sunken text-ink-subtle" aria-hidden="true"><Icon name="users" size={24} /></div>
            <h2 className="mt-4 text-sm font-extrabold text-ink">No groups yet</h2>
            <p className="mt-2 text-xs leading-5 text-ink-subtle">Groups you can join will appear here. {canCreate ? 'Create the first one from above.' : 'Check back when a new group is available.'}</p>
          </div>
        ) : (
          <div className="space-y-3"><label className="sr-only" htmlFor="group-search">Search groups</label><input id="group-search" value={groupQuery} onChange={e => setGroupQuery(e.target.value)} placeholder="Search groups, community or purpose…" className="w-full rounded-2xl border border-line bg-surface-raised px-3 py-2.5 text-sm outline-none focus:border-accent" />{filteredGroups.map(g => <GroupRow key={g.id} g={g} />)}{filteredGroups.length === 0 && <div className="rounded-2xl border border-line bg-surface-raised p-6 text-center text-sm text-ink-muted">No matching groups.</div>}</div>
        )}
      </div>
    </div>
  )
}
