import { createClient } from 'npm:@supabase/supabase-js@2.57.0'

const MODULE_TABLES: Record<string, Record<string, string>> = {
  ms_tracker: { departments: 'adhoc_departments', customers: 'adhoc_customers', tasks: 'adhoc_tasks', sessions: 'adhoc_task_sessions', logs: 'adhoc_logs' },
  reporting_tracker: { departments: 'reporting_departments', customers: 'reporting_customers', tasks: 'reporting_tasks', people: 'reporting_people', sessions: 'reporting_sessions', logs: 'reporting_logs' },
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...corsHeaders, 'Content-Type': 'application/json' },
})

const workEmail = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?@talview\.com$/
const isTalviewEmail = (email: string) => workEmail.test(email) && !email.includes('..')
const requesterColumns = 'id,name,email,department_id'

function requesterName(email: string, displayName?: string | null) {
  return displayName?.trim().slice(0, 120) || email.split('@')[0].split(/[._+-]+/)
    .map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

function sessionView(s: Record<string, unknown>) {
  return {
    id: s.id, runnerName: s.runner_name, state: s.state, workDate: s.work_date,
    startedAt: s.started_at, lastResumedAt: s.active_since, stoppedAt: s.stopped_at,
    accumulatedSeconds: s.accumulated_seconds,
  }
}

type ReportedEntry = {
  id: string; work_date: string; created_at: string;
  started_at: string | null; ended_at: string | null;
  duration_seconds: number; department_name: string;
  customer_name: string; task_name: string; remarks: string;
  owner_name: string; raised_by_name?: string;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  const authorization = req.headers.get('Authorization')
  if (!authorization?.startsWith('Bearer ')) return json({ error: 'Authentication required' }, 401)
  const url = Deno.env.get('SUPABASE_URL') ?? ''
  const key = Deno.env.get('SUPABASE_PUBLISHABLE_KEY') ?? Deno.env.get('SUPABASE_ANON_KEY') ?? ''
  if (!url || !key) return json({ error: 'Supabase function environment is incomplete' }, 500)

  const supabase = createClient(url, key, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const token = authorization.slice('Bearer '.length)
  const { data: authData, error: authError } = await supabase.auth.getUser(token)
  if (authError || !authData.user) return json({ error: 'Invalid or expired session' }, 401)

  try {
    const body = await req.json()
    const action = String(body.action ?? '')
    const args = body.args ?? {}
    const moduleKey = String(args.module ?? 'ms_tracker')
    const tables = MODULE_TABLES[moduleKey]
    if (!tables) throw new Error('Choose a valid tracker module')
    const serviceClient = () => {
      const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? Deno.env.get('SUPABASE_SECRET_KEY') ?? ''
      if (!serviceKey) throw new Error('WorkLog administration is not configured on this project')
      return createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
    }
    const ownProfile = async () => {
      const { data, error } = await serviceClient().from('adhoc_profiles')
        .select('id,role,job_role,job_roles,active').eq('id', authData.user.id).single()
      if (error) throw error
      if (!data.active) throw new Error('Account is inactive')
      return data
    }
    const settingsPermissions = async () => {
      const profile = await ownProfile()
      const { data: role, error } = await serviceClient().from('Work_log_roles')
        .select('rank').eq('name', profile.job_role ?? '').eq('is_access_role', false).maybeSingle()
      if (error) throw error
      const tier = role?.rank ?? null
      return { tier, manage: tier !== null && tier <= 2 }
    }
    const assertSettingsManager = async () => {
      await assertTracker()
      if (!(await settingsPermissions()).manage) throw new Error('Tier 1 or 2 access required')
    }
    const assertUserAdmin = async () => {
      if (!(await ownProfile()).job_roles?.includes('User Admin')) throw new Error('User Admin access required')
    }
    const assertTracker = async () => {
      const { data, error } = await supabase.rpc('worklog_module_access', { p_key: moduleKey })
      if (error) throw error
      if (!data) throw new Error('This tracker is not enabled for your account')
    }
    const moduleBootstrap = async (selectedTables = tables) => {
      const [departments, customers, tasks, sessions, people] = await Promise.all([
        supabase.from(selectedTables.departments).select('id,name').eq('active', true).order('sort_order').order('name'),
        supabase.from(selectedTables.customers).select('id,name').eq('active', true).order('sort_order').order('name'),
        supabase.from(selectedTables.tasks).select('id,name').eq('active', true).order('sort_order').order('name'),
        supabase.from(selectedTables.sessions).select('*').neq('state', 'submitted').order('created_at'),
        selectedTables.people ? supabase.from(selectedTables.people).select('id,name,department_id').eq('active', true).order('sort_order').order('name') : Promise.resolve({ data: [], error: null }),
      ])
      for (const result of [departments, customers, tasks, sessions, people]) if (result.error) throw result.error
      const activeDepartments = new Set((departments.data ?? []).map(d => d.id))
      return {
        config: { departments: departments.data, customers: customers.data, tasks: tasks.data,
          people: (people.data ?? []).filter(p => activeDepartments.has(p.department_id)) },
        sessions: (sessions.data ?? []).map(sessionView), serverNow: new Date().toISOString(),
      }
    }
    const validModules = async (value: unknown) => {
      const keys = Array.isArray(value) ? value.map(String) : []
      if (new Set(keys).size !== keys.length) throw new Error('Choose each tracker once')
      const { data, error } = await serviceClient().from('worklog_modules').select('key').eq('active', true)
      if (error) throw error
      const allowed = new Set((data ?? []).map(m => m.key))
      if (keys.some(key => !allowed.has(key))) throw new Error('Choose available tracker modules')
      return keys
    }
    const setUserModules = async (id: string, keys: string[]) => {
      const admin = serviceClient()
      const { data: before, error: beforeError } = await admin.from('worklog_user_modules')
        .select('module_key').eq('user_id', id)
      if (beforeError) throw beforeError
      const current = new Set((before ?? []).map(row => row.module_key))
      const desired = new Set(keys)
      const removed = [...current].filter(key => !desired.has(key))
      const changed = keys.filter(key => !current.has(key))
      if (removed.length) {
        const { error: deleteError } = await admin.from('worklog_user_modules')
          .delete().eq('user_id', id).in('module_key', removed)
        if (deleteError) throw deleteError
      }
      if (changed.length) {
        const { error } = await admin.from('worklog_user_modules')
          .upsert(changed.map(module_key => ({ user_id: id, module_key })))
        if (error) {
          if (removed.length) await admin.from('worklog_user_modules')
            .insert((before ?? []).filter(row => removed.includes(row.module_key)).map(row => ({ user_id: id, ...row })))
          throw error
        }
      }
    }
    const saveVendorAccount = async (id: string, displayName: string, keys: string[]) => {
      if (!args.vendorId) throw new Error('Choose a vendor organization')
      const { error } = await serviceClient().rpc('worklog_save_vendor_account', {
        p_actor: authData.user.id, p_user: id, p_vendor: args.vendorId,
        p_name: displayName, p_notify: args.vendorNotify === true, p_enabled: keys.includes('proctor_management'),
      })
      if (error) throw error
    }
    const validRoles = async (value: unknown) => {
      const roles = Array.isArray(value) ? value.map(String) : []
      const workRoles = roles.filter(r => r !== 'User Admin')
      if (roles.includes('Vendor') && roles.includes('User Admin')) throw new Error('Vendor accounts cannot have User Admin access')
      if (!roles.length || roles.length > 2 || workRoles.length !== 1 || roles.some(r => !r || r.length > 80) || new Set(roles).size !== roles.length)
        throw new Error('Choose one work role and optionally add User Admin')
      const { data, error } = await serviceClient().from('Work_log_roles').select('name,is_access_role').in('name', roles)
      if (error) throw error
      if (data?.length !== roles.length || data.some(r => r.is_access_role && r.name !== 'User Admin'))
        throw new Error('Choose valid WorkLog roles')
      return roles
    }
    const tiers = async () => {
      const { data, error } = await serviceClient().from('Work_log_roles').select('name,rank,is_access_role')
      if (error) throw error
      return new Map((data ?? []).filter(r => !r.is_access_role).map(r => [r.name, r.rank]))
    }
    const assertTreeTiers = (people: Array<{ id: string; manager_id: string | null; job_role: string | null; tree_placed: boolean }>, roleTiers: Map<string, number>) => {
      const byId = new Map(people.map(p => [p.id, p]))
      for (const person of people) {
        if (!person.tree_placed || !person.manager_id) continue
        const parent = byId.get(person.manager_id)
        if (!parent?.tree_placed) continue
        const parentTier = roleTiers.get(parent.job_role ?? '')
        const childTier = roleTiers.get(person.job_role ?? '')
        if (parentTier == null || childTier == null || parentTier >= childTier)
          throw new Error('A direct report must have a lower tier than their parent')
      }
    }

    if (action === 'bootstrap') {
      const displayName = authData.user.user_metadata?.full_name ?? authData.user.email?.split('@')[0] ?? 'New user'
      const { data: profileData, error: profileError } = await supabase.rpc('adhoc_ensure_profile', { p_display_name: displayName }).single()
      if (profileError) throw profileError
      const profile = profileData as { id: string; display_name: string; role: string; job_roles: string[] | null; job_role: string | null; email: string | null } | null
      if (!profile) throw new Error('Profile not found')
      const [moduleRows, grants] = await Promise.all([
        serviceClient().from('worklog_modules').select('key,name,sort_order').eq('active', true).order('sort_order'),
        serviceClient().from('worklog_user_modules').select('module_key').eq('user_id', profile.id),
      ])
      if (moduleRows.error) throw moduleRows.error
      if (grants.error) throw grants.error
      const granted = new Set((grants.data ?? []).map(g => g.module_key))
      const modules = (moduleRows.data ?? []).filter(m => granted.has(m.key) &&
        (profile.job_role !== 'Vendor' || m.key === 'proctor_management'))
      const trackers = modules.filter(m => MODULE_TABLES[m.key])
      const selected = trackers.some(m => m.key === moduleKey) ? moduleKey : trackers[0]?.key ?? null
      const initial = selected ? await (async () => {
        const selectedTables = MODULE_TABLES[selected]
        if (!selectedTables) return null
        return await moduleBootstrap(selectedTables)
      })() : null
      return json({
        user: { id: profile.id, name: profile.display_name, role: profile.role, roles: profile.job_roles ?? [], jobRole: profile.job_role, email: profile.email ?? authData.user.email },
        modules, activeModule: selected,
        config: initial?.config ?? { departments: [], customers: [], tasks: [], people: [] },
        sessions: initial?.sessions ?? [], serverNow: initial?.serverNow ?? new Date().toISOString(),
      })
    }
    if ((await ownProfile()).job_role === 'Vendor') throw new Error('This action requires a Talview account')

    if (action === 'module_bootstrap') {
      await assertTracker()
      return json(await moduleBootstrap())
    }

    if (action === 'reporting_requester_search' || action === 'reporting_requester_add') {
      if (moduleKey !== 'reporting_tracker') throw new Error('Open Reporting Tracker first')
      await assertTracker()
      const admin = serviceClient()
      const findSaved = async (email: string) => {
        const { data, error } = await admin.from('reporting_people')
          .select(`${requesterColumns},active,reporting_departments!inner(active)`).eq('email', email).maybeSingle()
          .overrideTypes<{id:string;name:string;department_id:string;active:boolean;reporting_departments:{active:boolean}}, {merge:false}>()
        if (error) throw error
        if (!data) return null
        if (!data.active || !data.reporting_departments?.active)
          throw new Error('This requirement raiser or their department is inactive. Ask a Tier 1 or Tier 2 user to review it in Settings.')
        const { id, name, department_id } = data
        return { id, name, email, department_id }
      }
      const findDirectoryName = async (email: string) => {
        const { data, error } = await admin.from('adhoc_profiles').select('display_name')
          .eq('email', email).eq('active', true).limit(1).maybeSingle()
        if (error) throw error
        return data?.display_name?.trim() || null
      }
      if (action === 'reporting_requester_search') {
        const query = String(args.query ?? '').trim()
        const email = query.toLowerCase()
        if (isTalviewEmail(email)) {
          const saved = await findSaved(email)
          if (saved) return json([saved])
          const displayName = await findDirectoryName(email)
          return json([{ id: null, name: requesterName(email, displayName), email,
            department_id: null, source: displayName ? 'directory' : 'email' }])
        }
        const term = query.replace(/[^\p{L}\p{N} .@+_-]/gu, '').trim().slice(0, 96)
        if (term.length < 2) return json([])
        const match = `*${term.replaceAll('_', '\\_')}*`
        const [saved, directory] = await Promise.all([
          admin.from('reporting_people').select(`${requesterColumns},reporting_departments!inner(active)`)
            .eq('active', true).eq('reporting_departments.active', true)
            .or(`name.ilike.${match},email.ilike.${match}`).order('name').limit(8),
          admin.from('adhoc_profiles').select('display_name,email').eq('active', true)
            .ilike('email', '%@talview.com').or(`display_name.ilike.${match},email.ilike.${match}`).order('display_name').limit(8),
        ])
        if (saved.error) throw saved.error
        if (directory.error) throw directory.error
        const people: Array<{id: string | null; name: string; email: string | null; department_id: string | null}> =
          (saved.data ?? []).map(({id,name,email,department_id}) => ({id,name,email,department_id}))
        const savedEmails = new Set(people.map(person => person.email))
        for (const entry of directory.data ?? []) {
          const email = entry.email?.trim().toLowerCase()
          if (!email || !isTalviewEmail(email) || savedEmails.has(email)) continue
          savedEmails.add(email)
          people.push({ id: null, name: requesterName(email, entry.display_name), email, department_id: null })
        }
        return json(people.slice(0, 10))
      }

      const email = String(args.email ?? '').trim().toLowerCase()
      if (!isTalviewEmail(email)) throw new Error('Enter a valid @talview.com email address')
      const existing = await findSaved(email)
      if (existing) return json(existing)

      const departmentId = String(args.departmentId ?? '')
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(departmentId))
        throw new Error('Choose a department before adding this person')
      const [department, displayName] = await Promise.all([
        admin.from('reporting_departments').select('id').eq('id', departmentId).eq('active', true).maybeSingle(),
        findDirectoryName(email),
      ])
      if (department.error) throw department.error
      if (!department.data) throw new Error('Choose an active Reporting Tracker department')
      const name = requesterName(email, displayName)
      const { data, error } = await admin.from('reporting_people').insert({email, name, department_id:departmentId})
        .select(requesterColumns).single()
      if (error?.code === '23505') {
        const alreadyAdded = await findSaved(email)
        if (alreadyAdded) return json(alreadyAdded)
      }
      if (error) throw error
      return json(data)
    }

    if (action === 'create_runner') {
      await assertTracker()
      const { data, error } = await supabase.rpc(moduleKey === 'ms_tracker' ? 'adhoc_create_session' : 'reporting_create_session', { p_runner_name: args.name })
      if (error) throw error
      return json({ session: sessionView(data), serverNow: new Date().toISOString() })
    }
    if (action === 'rename_runner') {
      await assertTracker()
      const { data, error } = await supabase.rpc(moduleKey === 'ms_tracker' ? 'adhoc_rename_session' : 'reporting_rename_session', { p_session_id: args.id, p_runner_name: args.name })
      if (error) throw error
      return json(sessionView(data))
    }
    if (action === 'timer_action') {
      await assertTracker()
      const { data, error } = await supabase.rpc(moduleKey === 'ms_tracker' ? 'adhoc_timer_action' : 'reporting_timer_action', { p_session_id: args.id, p_action: args.action })
      if (error) throw error
      return json({ session: sessionView(data), serverNow: new Date().toISOString() })
    }
    if (action === 'discard_runner') {
      await assertTracker()
      const { error } = await supabase.rpc(moduleKey === 'ms_tracker' ? 'adhoc_discard_session' : 'reporting_discard_session', { p_session_id: args.id })
      if (error) throw error
      return json({ ok: true })
    }
    if (action === 'submit_task') {
      await assertTracker()
      const { data, error } = moduleKey === 'ms_tracker'
        ? await supabase.rpc('adhoc_submit_task', {
          p_session_id: args.sessionId, p_department_id: args.departmentId,
          p_customer_id: args.customerId, p_task_id: args.taskId, p_remarks: args.remarks ?? '',
        })
        : await supabase.rpc('reporting_submit_task_customers', {
          p_session_id: args.sessionId, p_raised_by_id: args.raisedById,
          p_customer_ids: args.customerIds ?? (args.customerId ? [args.customerId] : []),
          p_task_id: args.taskId, p_remarks: args.remarks ?? '',
        })
      if (error) throw error
      return json({ id: data.id, duration: data.duration_seconds })
    }
    if (action === 'submit_manual_task') {
      await assertTracker()
      const start = new Date(String(args.startedAt ?? ''))
      const stop = new Date(String(args.stoppedAt ?? ''))
      const workDate = String(args.workDate ?? '')
      const seconds = Math.floor((stop.getTime() - start.getTime()) / 1000)
      if (!Number.isFinite(seconds) || seconds < 1 || seconds > 2147483647 || stop.getTime() > Date.now() + 60000)
        throw new Error('Choose a start before the stop time, with at least one second of completed work and no future stop time')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) throw new Error('Choose a valid work date')
      const shared = { p_task_id: args.taskId,
        p_work_date: workDate, p_started_at: start.toISOString(),
        p_stopped_at: stop.toISOString(), p_remarks: args.remarks ?? '' }
      const { data, error } = moduleKey === 'ms_tracker'
        ? await supabase.rpc('adhoc_submit_manual_task', { ...shared, p_customer_id: args.customerId, p_department_id: args.departmentId })
        : await supabase.rpc('reporting_submit_manual_task_customers', {
          ...shared, p_raised_by_id: args.raisedById,
          p_customer_ids: args.customerIds ?? (args.customerId ? [args.customerId] : []),
        })
      if (error) throw error
      return json({ id: data.id, duration: data.duration_seconds })
    }
    if (action === 'dashboard') {
      await assertTracker()
      const from = String(args.from ?? '')
      const to = String(args.to ?? '')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to)
        throw new Error('Choose a valid dashboard date range')
      const { data, error } = await supabase.rpc(moduleKey === 'ms_tracker' ? 'adhoc_dashboard_v2' : 'reporting_dashboard', { p_from: from, p_to: to })
      if (error) throw error
      return json(data)
    }
    if (action === 'get_editable_entry') {
      await assertTracker()
      const fields = 'id,updated_at,work_date,started_at,ended_at,duration_seconds,remarks,department_id,department_name,customer_id,customer_name,task_id,task_name'
      const { data, error } = await supabase.from(tables.logs)
        .select(moduleKey === 'reporting_tracker' ? fields + ',customer_ids,raised_by_id,raised_by_name' : fields)
        .eq('owner_id', authData.user.id).eq('id', args.id).maybeSingle()
      if (error) throw error
      if (!data) throw new Error('You can only edit entries you submitted')
      return json(data)
    }
    if (action === 'update_data_entry') {
      const { error } = await supabase.rpc('worklog_edit_entry', {
        p_module: moduleKey, p_id: args.id, p_expected_updated_at: args.expectedUpdatedAt, p_changes: args.changes,
      })
      if (error) throw error
      return json({ ok: true })
    }
    if (action === 'data_entries') {
      await assertTracker()
      const offset = Number(args.offset ?? 0)
      const limit = Number(args.limit ?? 51)
      const from = String(args.from ?? '')
      const to = String(args.to ?? '')
      const asOf = String(args.asOf ?? '')
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
        throw new Error('Choose a valid entries page')
      if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) || (from && to && from > to))
        throw new Error('Choose a valid entries date range')
      if (asOf && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(asOf))
        throw new Error('Choose a valid export time')
      const { data, error } = await supabase.rpc(moduleKey === 'ms_tracker' ? 'adhoc_reported_entries' : 'reporting_entries', {
        p_from: from || null, p_to: to || null, p_as_of: asOf || null,
        p_offset: offset, p_limit: limit,
      })
      if (error) throw error
      const rows = (data ?? []) as ReportedEntry[]
      const editable = new Set<string>()
      if (!asOf && rows.length) {
        const { data: owned, error: ownershipError } = await supabase.from(tables.logs).select('id')
          .eq('owner_id', authData.user.id).in('id', rows.map(row => row.id))
        if (ownershipError) throw ownershipError
        for (const entry of owned ?? []) editable.add(entry.id)
      }
      return json(rows.map(row => ({
        id: row.id, date: row.work_date, loggedAt: row.created_at,
        owner: row.owner_name,
        department: row.department_name, customer: row.customer_name, task: row.task_name,
        raisedBy: row.raised_by_name ?? null,
        startedAt: row.started_at, stoppedAt: row.ended_at,
        seconds: row.duration_seconds, remarks: row.remarks, editable: editable.has(row.id),
      })))
    }
    if (action === 'activity') {
      await assertTracker()
      const { data, error } = await supabase.from(tables.logs)
        .select('id,owner_id,work_date,task_name,department_name,customer_name,duration_seconds,remarks')
        .order('work_date', { ascending: false }).order('created_at', { ascending: false }).limit(100)
      if (error) throw error
      const ownerIds = [...new Set((data ?? []).map(row => row.owner_id))]
      const { data: profiles, error: profileError } = ownerIds.length
        ? await supabase.from('adhoc_profiles').select('id,display_name').in('id', ownerIds)
        : { data: [], error: null }
      if (profileError) throw profileError
      const names = new Map((profiles ?? []).map(p => [p.id, p.display_name]))
      return json((data ?? []).map(row => ({
        date: row.work_date, name: names.get(row.owner_id) ?? 'Team member', task: row.task_name,
        department: row.department_name, customer: row.customer_name,
        duration: `${Math.floor(row.duration_seconds / 3600).toString().padStart(2,'0')}:${Math.floor(row.duration_seconds % 3600 / 60).toString().padStart(2,'0')}:${(row.duration_seconds % 60).toString().padStart(2,'0')}`,
        remarks: row.remarks,
      })))
    }
    if (action === 'get_settings') {
      await assertTracker()
      const permissions = await settingsPermissions()
      if (permissions.tier === null) throw new Error('A work role is required for Settings')
      const admin = serviceClient()
      const readConfig = (table: string) => {
        const query = admin.from(table).select('id,name,active,sort_order').order('sort_order').order('name')
        return permissions.manage ? query : query.eq('active', true)
      }
      const peopleFields = permissions.manage ? 'id,name,email,department_id,active,sort_order' : 'id,name,department_id,active,sort_order'
      const peopleQuery = tables.people ? admin.from(tables.people).select(peopleFields).order('sort_order').order('name') : null
      const [departments, customers, tasks, people] = await Promise.all([
        readConfig(tables.departments), readConfig(tables.customers), readConfig(tables.tasks),
        peopleQuery ? (permissions.manage ? peopleQuery : peopleQuery.eq('active', true)) : { data: [], error: null },
      ])
      for (const result of [departments, customers, tasks, people]) if (result.error) throw result.error
      return json({ departments: departments.data, customers: customers.data, tasks: tasks.data,
        people: people.data, permissions })
    }
    if (action === 'config_add') {
      await assertTracker()
      const type = String(args.type)
      const table = tables[type]
      const name = String(args.name ?? '').trim()
      if (!table || !['departments','customers','tasks','people'].includes(type)) throw new Error('Choose a valid settings list')
      const permissions = await settingsPermissions()
      if (permissions.tier === null) throw new Error('A work role is required for Settings')
      if (type !== 'tasks' && !permissions.manage) throw new Error('Tier 1 or 2 access required')
      if (!name || name.length > 120) throw new Error('Enter a name of 1–120 characters')
      const values: Record<string, unknown> = { name }
      if (type === 'people') {
        const { data: department, error: departmentError } = await serviceClient().from(tables.departments)
          .select('id').eq('id', String(args.departmentId ?? '')).eq('active', true).maybeSingle()
        if (departmentError) throw departmentError
        if (!department) throw new Error('Choose an active department for this person')
        values.department_id = department.id
      }
      const { data, error } = await serviceClient().from(table).insert(values)
        .select(type === 'people' ? 'id,name,active,sort_order,department_id' : 'id,name,active,sort_order').single()
      if (error) throw error
      return json(data)
    }
    if (action === 'config_rename') {
      await assertSettingsManager()
      const type = String(args.type)
      const table = tables[type]
      const id = String(args.id ?? '')
      const name = String(args.name ?? '').trim()
      if (!table || !['departments','customers','tasks','people'].includes(type)) throw new Error('Choose a valid settings list')
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('Choose a valid entry')
      if (!name || name.length > 120) throw new Error('Enter a name of 1–120 characters')
      const values: Record<string, unknown> = { name }
      if (type === 'people') {
        const { data: department, error: departmentError } = await serviceClient().from(tables.departments)
          .select('id').eq('id', String(args.departmentId ?? '')).eq('active', true).maybeSingle()
        if (departmentError) throw departmentError
        if (!department) throw new Error('Choose an active department for this person')
        values.department_id = department.id
      }
      const { data, error } = await serviceClient().from(table).update(values)
        .eq('id', id).select(type === 'people' ? `${requesterColumns},active,sort_order` : 'id,name,active,sort_order').maybeSingle()
      if (error) throw error
      if (!data) throw new Error('Entry not found')
      return json(data)
    }
    if (action === 'config_toggle') {
      await assertSettingsManager()
      const type = String(args.type)
      const table = tables[type]
      if (!table || !['departments','customers','tasks','people'].includes(type)) throw new Error('Choose a valid settings list')
      if (typeof args.active !== 'boolean') throw new Error('Choose active or inactive status')
      const { data, error } = await serviceClient().from(table).update({ active: args.active })
        .eq('id', args.id).select('id,name,active,sort_order').single()
      if (error) throw error
      return json(data)
    }
    if (action === 'config_delete_task') {
      await assertSettingsManager()
      const id = String(args.id ?? '')
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
        throw new Error('Choose a valid task')
      const { data, error } = await serviceClient().from(tables.tasks).delete()
        .eq('id', id).select('id,name').maybeSingle()
      if (error) throw error
      if (!data) throw new Error('Task not found or no longer available')
      return json(data)
    }
    if (action === 'list_modules') {
      await assertUserAdmin()
      const { data, error } = await serviceClient().from('worklog_modules')
        .select('key,name,sort_order').eq('active', true).order('sort_order')
      if (error) throw error
      return json(data)
    }
    if (action === 'list_users') {
      await assertUserAdmin()
      const [people, grants] = await Promise.all([
        serviceClient().from('adhoc_profiles')
          .select('id,email,display_name,job_role,job_roles,manager_id,active,tree_placed,tree_col,tree_row').order('display_name'),
        serviceClient().from('worklog_user_modules').select('user_id,module_key'),
      ])
      if (people.error) throw people.error
      if (grants.error) throw grants.error
      const byUser = new Map<string, string[]>()
      for (const grant of grants.data ?? []) {
        byUser.set(grant.user_id, [...(byUser.get(grant.user_id) ?? []), grant.module_key])
      }
      return json((people.data ?? []).map(person => ({ ...person, modules: byUser.get(person.id) ?? [] })))
    }
    if (action === 'set_user_active') {
      await assertUserAdmin()
      const id = String(args.id ?? '')
      const active = args.active
      if (typeof active !== 'boolean') throw new Error('Choose active or inactive status')
      if (id === authData.user.id && !active) throw new Error('You cannot deactivate your own account')
      const admin = serviceClient()
      const { data: target, error: targetError } = await admin.from('adhoc_profiles')
        .select('id,active').eq('id', id).single()
      if (targetError || !target) throw new Error('User not found')
      if (target.active === active) return json(target)
      const banDuration = active ? 'none' : '876000h'
      const rollbackDuration = active ? '876000h' : 'none'
      const { error: authUpdateError } = await admin.auth.admin.updateUserById(id, { ban_duration: banDuration })
      if (authUpdateError) throw authUpdateError
      const { data, error } = await admin.from('adhoc_profiles').update({ active })
        .eq('id', id).select('id,active').single()
      if (error) {
        const { error: rollbackError } = await admin.auth.admin.updateUserById(id, { ban_duration: rollbackDuration })
        if (rollbackError) console.error('Could not restore Auth ban after profile update error', rollbackError)
        throw error
      }
      return json(data)
    }
    if (action === 'delete_user') {
      await assertUserAdmin()
      const id = String(args.id ?? '')
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
        throw new Error('Choose a valid user')
      if (id === authData.user.id) throw new Error('You cannot delete your own account')
      const admin = serviceClient()
      const { data: target, error: targetError } = await admin.from('adhoc_profiles')
        .select('id').eq('id', id).maybeSingle()
      if (targetError) throw targetError
      if (!target) throw new Error('User not found')
      const { error } = await admin.auth.admin.deleteUser(id)
      if (error) throw error
      return json({ id, deleted: true })
    }
    if (action === 'my_profile') {
      await ownProfile()
      const admin = serviceClient()
      const { data: profile, error } = await admin.from('adhoc_profiles')
        .select('id,email,display_name,job_role,job_roles,manager_id')
        .eq('id', authData.user.id).single()
      if (error) throw error
      const [roleResult, managerResult] = await Promise.all([
        profile.job_role
          ? admin.from('Work_log_roles').select('rank').eq('name', profile.job_role).maybeSingle()
          : Promise.resolve({ data: null, error: null }),
        profile.manager_id
          ? admin.from('adhoc_profiles').select('display_name').eq('id', profile.manager_id).maybeSingle()
          : Promise.resolve({ data: null, error: null }),
      ])
      if (roleResult.error) throw roleResult.error
      if (managerResult.error) throw managerResult.error
      return json({ ...profile, tier: roleResult.data?.rank ?? null, manager_name: managerResult.data?.display_name ?? null })
    }
    if (action === 'reporting_board') {
      await ownProfile()
      const admin = serviceClient()
      const [people, roles] = await Promise.all([
        admin.from('adhoc_profiles')
          .select('id,display_name,job_role,manager_id,tree_col,tree_row')
          .eq('active', true).eq('tree_placed', true).order('display_name'),
        admin.from('Work_log_roles').select('name,rank').eq('is_access_role', false),
      ])
      if (people.error) throw people.error
      if (roles.error) throw roles.error
      return json({ people: people.data, roles: roles.data })
    }
    if (action === 'list_roles') {
      await assertUserAdmin()
      const { data, error } = await serviceClient().from('Work_log_roles')
        .select('name,rank,is_access_role').order('rank').order('name')
      if (error) throw error
      return json(data)
    }
    if (action === 'create_role') {
      await assertUserAdmin()
      const name = String(args.name ?? '').trim()
      const rank = Number(args.rank)
      if (name.length < 2 || name.length > 80 || !Number.isInteger(rank) || rank < 1 || rank > 9999)
        throw new Error('Enter a role name and tier from 1 to 9999')
      const { data, error } = await serviceClient().from('Work_log_roles')
        .insert({ name, rank, is_access_role: false }).select('name,rank,is_access_role').single()
      if (error) throw error
      return json(data)
    }
    if (action === 'set_role_rank') {
      await assertUserAdmin()
      const name = String(args.name ?? '')
      const rank = Number(args.rank)
      if (!Number.isInteger(rank) || rank < 1 || rank > 9999) throw new Error('Tier must be from 1 to 9999')
      if (name === 'Vendor') throw new Error('Vendor is an external account role')
      const roleTiers = await tiers()
      if (!roleTiers.has(name)) throw new Error('Choose a work role')
      roleTiers.set(name, rank)
      const { data: people, error: peopleError } = await serviceClient().from('adhoc_profiles')
        .select('id,manager_id,job_role,tree_placed')
      if (peopleError) throw peopleError
      assertTreeTiers(people ?? [], roleTiers)
      const { data, error } = await serviceClient().from('Work_log_roles')
        .update({ rank }).eq('name', name).eq('is_access_role', false)
        .select('name,rank,is_access_role').single()
      if (error) throw error
      return json(data)
    }
    if (action === 'update_user_tree') {
      await assertUserAdmin()
      const admin = serviceClient()
      const id = String(args.id ?? '')
      const displayName = String(args.displayName ?? '').trim()
      const roles = await validRoles(args.roles)
      const modules = args.modules === undefined ? null : await validModules(args.modules)
      if (roles.includes('Vendor') && modules?.some(key => key !== 'proctor_management'))
        throw new Error('Vendor accounts can only receive Proctor Management access')
      if (!displayName || displayName.length > 120) throw new Error('Enter a name of 1–120 characters')
      const { data: people, error: peopleError } = await admin.from('adhoc_profiles')
        .select('id,active,display_name,job_roles,job_role,manager_id,tree_placed')
      if (peopleError) throw peopleError
      const target = people?.find(p => p.id === id)
      if (!target) throw new Error('User not found')
      if (id === authData.user.id && target.job_roles?.includes('User Admin') && !roles.includes('User Admin'))
        throw new Error('You cannot remove your own User Admin access')
      const jobRole = roles.find(r => r !== 'User Admin') ?? null
      assertTreeTiers((people ?? []).map(p => p.id === id ? { ...p, job_role: jobRole } : p), await tiers())
      if (jobRole === 'Vendor') {
        if (!modules) throw new Error('Choose module access for the vendor account')
        await saveVendorAccount(id, displayName, modules)
        return json({ id, display_name: displayName, job_role: jobRole, job_roles: roles, modules })
      }
      const { data, error } = await admin.from('adhoc_profiles')
        .update({ display_name: displayName, job_roles: roles, job_role: jobRole })
        .eq('id', id).select('id,email,display_name,job_role,job_roles,manager_id,active,tree_placed,tree_col,tree_row').single()
      if (error) throw error
      try { if (modules) await setUserModules(id, modules) }
      catch (moduleError) {
        await admin.from('adhoc_profiles').update({ display_name: target.display_name,
          job_roles: target.job_roles, job_role: target.job_role }).eq('id', id)
        throw moduleError
      }
      return json({ ...data, modules })
    }
    if (action === 'place_tree_user') {
      await assertUserAdmin()
      const admin = serviceClient()
      const id = String(args.id ?? '')
      const parentId = args.parentId ? String(args.parentId) : null
      const { data: people, error: peopleError } = await admin.from('adhoc_profiles')
        .select('id,manager_id,active,job_role,tree_placed,tree_col,tree_row')
      if (peopleError) throw peopleError
      const byId = new Map((people ?? []).map(p => [p.id, p]))
      const target = byId.get(id)
      if (!target?.active) throw new Error('Choose an active person')
      let col: number
      let row: number
      col = Number(args.col)
      row = Number(args.row)
      if (!Number.isInteger(col) || !Number.isInteger(row) || col < 0 || col > 10000 || row < 0 || row > 10000)
        throw new Error('Drop onto a valid board position')
      if (parentId) {
        const parent = byId.get(parentId)
        if (!parent?.active || !parent.tree_placed) throw new Error('Drop onto a person already on the board')
        const roleTiers = await tiers()
        const parentTier = roleTiers.get(parent.job_role ?? '')
        const childTier = roleTiers.get(target.job_role ?? '')
        if (parentTier == null || childTier == null || parentTier >= childTier)
          throw new Error('A direct report must have a lower tier than their parent')
        const seen = new Set<string>()
        let cursor: string | null = parentId
        while (cursor) {
          if (cursor === id || seen.has(cursor)) throw new Error('Reporting lines cannot form a loop')
          seen.add(cursor)
          cursor = byId.get(cursor)?.manager_id ?? null
        }
      }
      const { data, error } = await admin.from('adhoc_profiles')
        .update({ manager_id: parentId, tree_placed: true, tree_col: col, tree_row: row })
        .eq('id', id).select('id,manager_id,tree_placed,tree_col,tree_row').single()
      if (error) throw error
      return json(data)
    }
    if (action === 'arrange_tree') {
      await assertUserAdmin()
      const admin = serviceClient()
      const { data: people, error } = await admin.from('adhoc_profiles')
        .select('id,manager_id,tree_col,tree_row,display_name')
        .eq('active', true).eq('tree_placed', true)
      if (error) throw error
      type TreePerson = NonNullable<typeof people>[number]
      const byId = new Map((people ?? []).map(p => [p.id, p]))
      const children = new Map<string, TreePerson[]>()
      const roots: TreePerson[] = []
      for (const person of people ?? []) {
        if (person.manager_id && byId.has(person.manager_id)) {
          const group = children.get(person.manager_id) ?? []
          group.push(person)
          children.set(person.manager_id, group)
        } else roots.push(person)
      }
      const sortByPosition = (a: TreePerson, b: TreePerson) =>
        (a.tree_col ?? 0) - (b.tree_col ?? 0) || a.display_name.localeCompare(b.display_name)
      roots.sort(sortByPosition)
      for (const group of children.values()) group.sort(sortByPosition)
      const arranged: { id: string; col: number; row: number }[] = []
      const visited = new Set<string>()
      let nextLeaf = 0
      const position = (person: TreePerson, depth: number): number => {
        if (visited.has(person.id)) throw new Error('Reporting board contains a loop')
        visited.add(person.id)
        const reports = children.get(person.id) ?? []
        const centers = reports.map(report => position(report, depth + 1))
        const center = centers.length ? (centers[0] + centers[centers.length - 1]) / 2 : 130 + nextLeaf++ * 220
        const col = Math.round(center - 90), row = 40 + depth * 175
        if (col > 10000 || row > 10000) throw new Error('Board is too large to arrange')
        arranged.push({ id: person.id, col, row })
        return center
      }
      for (const root of roots) position(root, 0)
      if (visited.size !== (people ?? []).length) throw new Error('Reporting board contains a loop')
      for (let start = 0; start < arranged.length; start += 4) {
        const results = await Promise.all(arranged.slice(start, start + 4).map(item =>
          admin.from('adhoc_profiles')
            .update({ tree_col: item.col, tree_row: item.row }).eq('id', item.id)
        ))
        const failure = results.find(result => result.error)
        if (failure?.error) throw failure.error
      }
      return json({ positions: arranged })
    }
    if (action === 'remove_tree_user') {
      await assertUserAdmin()
      const admin = serviceClient()
      const id = String(args.id ?? '')
      const { data: target, error: targetError } = await admin.from('adhoc_profiles')
        .select('id,manager_id,tree_placed').eq('id', id).single()
      if (targetError || !target?.tree_placed) throw new Error('Choose a person on the board')
      const { error: childrenError } = await admin.from('adhoc_profiles').update({ manager_id: target.manager_id }).eq('manager_id', id)
      if (childrenError) throw childrenError
      const { error } = await admin.from('adhoc_profiles')
        .update({ manager_id: null, tree_placed: false, tree_col: null, tree_row: null }).eq('id', id)
      if (error) throw error
      return json({ id })
    }
    if (action === 'create_user') {
      await assertUserAdmin()
      const email = String(args.email ?? '').trim().toLowerCase()
      const displayName = String(args.displayName ?? '').trim()
      const password = String(args.password ?? '')
      const roles = await validRoles(args.roles ?? (args.jobRole ? [args.jobRole] : []))
      const modules = await validModules(args.modules ?? (roles.includes('Vendor') ? [] : ['ms_tracker']))
      if (roles.includes('Vendor') && modules.some(key => key !== 'proctor_management'))
        throw new Error('Vendor accounts can only receive Proctor Management access')
      const jobRole = roles.find(r => r !== 'User Admin') ?? null
      if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error('Enter a valid email address')
      if (!displayName || displayName.length > 120) throw new Error('Enter a name of 1–120 characters')
      if (password.length < 12 || password.length > 128) throw new Error('Use an initial password of 12–128 characters')
      const admin = serviceClient()
      if (jobRole === 'Vendor' && !args.vendorId) throw new Error('Choose a vendor organization')
      const { data: created, error: createError } = await admin.auth.admin.createUser({
        email, password, email_confirm: true, user_metadata: { full_name: displayName },
      })
      if (createError) throw createError
      if (!created.user) throw new Error('Supabase Auth did not return the created user')
      const { data: profile, error: profileError } = await admin.from('adhoc_profiles').insert({
        id: created.user.id, email, display_name: displayName, job_role: jobRole, job_roles: roles,
        manager_id: null, role: 'employee',
      }).select('id,email,display_name,job_role,job_roles,manager_id,active').single()
      if (profileError) {
        const { error: cleanupError } = await admin.auth.admin.deleteUser(created.user.id)
        if (cleanupError) console.error('Failed to clean up Auth user after profile creation error', cleanupError)
        throw profileError
      }
      try {
        if (jobRole === 'Vendor') await saveVendorAccount(created.user.id, displayName, modules)
        else await setUserModules(created.user.id, modules)
      }
      catch (moduleError) {
        const { error: cleanupError } = await admin.auth.admin.deleteUser(created.user.id)
        if (cleanupError) console.error('Failed to clean up Auth user after module grant error', cleanupError)
        throw moduleError
      }
      return json({ user: { ...profile, modules }, invited: false })
    }
    return json({ error: 'Unknown action' }, 400)
  } catch (error) {
    console.error('adhoc-api request failed', error)
    return json({ error: error instanceof Error ? error.message : 'Request failed' }, 400)
  }
})
