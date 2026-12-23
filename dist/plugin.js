exports.version = 3.3
exports.repo = "hugo529100/hfs-Frontend-Access-Speed"
exports.description = 'Improves frontend access speed with on-demand heavy plugins, batched UI refresh, server folders that are shown without probing, offline drive filtering, and idle element cleanup.'
exports.apiRequired = 14

const defaultOnDemand = [
    'Videos-player: mp4,webm,mkv,mov,avi,m4v,mpg,mpeg,wmv,flv,ts,m2ts,ogv,3gp,3g2,rm,rmvb,asf,vob,divx',
    'unsupported-videos: avi,mkv,mp4,mov,mpg,mpeg,m4v,webm,wmv,flv,ts,ogv,3gp',
    'Musicplayer: aac,flac,mka,mp3,ogg,opus,wav,wma,m4a,aif,aiff,alac,dsd,dsf,dff,ape,m3u',
    'MVfiles-covers: mp4,webm,mkv,mov,avi,m4v,mpg,mpeg,wmv,flv,ts,mp3,flac,wav,aac,ogg,opus,m4a,wma,aiff,ape',
    'Image-browser: jpg,jpeg,png,gif,webp,bmp,svg,avif,ico,tif,tiff,psd',
    'Bmp-support: bmp',
    'Psd-support: psd',
    'TIFF-Support: tif,tiff',
    'Doc-viewer: txt,log,nfo,readme,rtf,md,markdown,tex,json,xml,csv,tsv,yml,yaml,ini,cfg,conf,config,properties,env,toml,lock,srt,vtt,ass,ssa,sub,template,spec,webapp,arg,gitignore,gitattributes,editorconfig,dockerignore,gradle,makefile,mk,css,scss,sass,less,js,mjs,cjs,ts,jsx,tsx,py,rb,php,pl,lua,sh,bash,zsh,fish,bat,cmd,ps1,c,h,cpp,hpp,cc,hxx,java,kt,swift,go,rs,sql,graphql,gql,gcode',
].join('\n')

exports.config = {
    serverDriveOptimization: {
        type: 'boolean',
        label: 'Optimize server folders and drive visibility',
        helperText: 'One combined server-side option: show every server folder without probing its disk source, and hide folders whose Windows drive letter is not currently online. Offline drives are detected without reading the disk; when a drive appears, clients are notified and their lists reload. Default: on.',
        defaultValue: true,
    },
}

const defaultKeep = [
    'Orange-theme', 'Orange-8bit-filter', 'Frontend-toggles', 'Menu-Reorder',
    'Page-scale-custom', 'Rightclick-menu', 'Better-select', 'Fixed-folder-order',
    'Tiles-plus', 'Hide-file', 'Stop-images-on-navigate',
].join('\n')

// ---------------------------------------------------------------------------
// Server side: Show-without-probing + offline drive filtering
// ---------------------------------------------------------------------------

const DRIVE_CHANNEL = 'frontendAccessSpeedDrives'
let serverApi = null
let hiddenDrivesEnabled = true
let onlineDrives = new Set()
let onlineReady = false
let monitorProcess = null
let monitorStopped = false
let monitorRestartTimer = null
let sharedDriveTimer = null
let sharedDriveMissSince = 0

function driveLetterOf(source) {
    const m = /^([A-Za-z]):(?:[\\/]|$)/.exec(String(source || ''))
    return m ? m[1].toUpperCase() : ''
}

function isDirectoryNode(node) {
    if (!node || node.url) return false
    if (Array.isArray(node.children) && node.children.length) return true
    if (node.isFolder === true) return true
    const s = String(node.source || '')
    if (!s) return false
    return /^[A-Za-z]:[\\/]?$/.test(s) || /[\\/]$/.test(s)
}

function sameDriveSet(a, b) {
    if (a.size !== b.size) return false
    for (const x of a) if (!b.has(x)) return false
    return true
}

function notifyDrives() {
    if (!serverApi) return
    try {
        serverApi.notifyClient(DRIVE_CHANNEL, 'drives', {
            online: [...onlineDrives].sort(),
            at: Date.now(),
        })
    } catch (e) { /* client notifications are best-effort */ }
}

function applyDriveLetters(letters) {
    const next = new Set((Array.isArray(letters) ? letters : [])
        .map(x => String(x).trim().toUpperCase())
        .filter(x => /^[A-Z]$/.test(x)))
    const changed = !onlineReady || !sameDriveSet(next, onlineDrives)
    onlineDrives = next
    onlineReady = true
    if (changed) notifyDrives()
}

function sharedDriveSnapshot(api) {
    try {
        const results = api.customApiCall('diskMonitorOnlineDrives')
        if (!Array.isArray(results)) return null
        return results.find(x => x && typeof x === 'object' && typeof x.ready === 'boolean') || null
    } catch (e) {
        return null
    }
}

function diskMonitorInstalled(api) {
    try {
        const mgr = api.require('./plugins')
        if (!mgr) return false
        const info = mgr.getPluginInfo?.('Disk-monitor')
            || mgr.findPluginByRepo?.('hugo529100/hfs-Disk-monitor')
        if (!info) return false
        if (typeof mgr.isPluginEnabled === 'function' && !mgr.isPluginEnabled(info.id, true))
            return false
        return true
    } catch (e) {
        return false
    }
}

async function applySeeWithoutProbing(api, enabled = true) {
    let vfsModule
    try { vfsModule = api.require('./vfs') } catch { return 0 }
    const root = vfsModule?.vfs?.compiled?.()
    if (!root) return 0
    const target = enabled !== false
    let changed = 0
    const walk = parent => {
        for (const node of parent.children || []) {
            if (isDirectoryNode(node)) {
                // Runtime isFolder avoids a new stat; see_without_probing is what is persisted.
                if (target && node.isFolder !== true) node.isFolder = true
                if (node.see_without_probing !== target) {
                    node.see_without_probing = target
                    changed++
                }
            }
            walk(node)
        }
    }
    walk(root)
    if (changed && typeof vfsModule.saveVfs === 'function') {
        try { await vfsModule.saveVfs() } catch (e) {
            api.log('[Frontend-Access-Speed] saveVfs failed:', String(e?.message || e))
        }
    }
    return changed
}

const DRIVE_CHECK_SECONDS = 10
const IDLE_CLEANUP_MINUTES = 10

function startDriveMonitor(api) {
    if (process.platform !== 'win32' || monitorProcess) return Promise.resolve()
    monitorStopped = false
    const cp = api.require('child_process')
    const seconds = DRIVE_CHECK_SECONDS
    const script = `
$ErrorActionPreference = 'SilentlyContinue'
$self = $PID
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.ProcessId -ne $self -and $_.CommandLine -and $_.CommandLine.Contains('HFS-FrontendSpeed-drives') } |
    ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force } catch {} }
$out = [Console]::OpenStandardOutput()
while ($true) {
    try {
        $d = [System.IO.Directory]::GetLogicalDrives() | ForEach-Object { $_.Substring(0,1).ToUpperInvariant() } | Sort-Object -Unique
        $line = 'drives:' + ($d -join ',')
    } catch { $line = 'drives:' }
    $b = [System.Text.Encoding]::ASCII.GetBytes($line + [char]10)
    $out.Write($b, 0, $b.Length)
    $out.Flush()
    Start-Sleep -Seconds ${seconds}
}
`
    return new Promise(resolve => {
        let settled = false
        const finish = () => {
            if (settled) return
            settled = true
            resolve()
        }
        try {
            const child = cp.spawn('powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', script],
                { windowsHide: true })
            monitorProcess = child
            let buffer = ''
            child.stdout.on('data', data => {
                buffer += data.toString('ascii')
                let at
                while ((at = buffer.indexOf('\n')) >= 0) {
                    const line = buffer.slice(0, at).trim()
                    buffer = buffer.slice(at + 1)
                    if (!line.startsWith('drives:')) continue
                    const letters = line.slice(7).split(',')
                    applyDriveLetters(letters)
                    finish()
                }
            })
            child.stderr.on('data', data => {
                const text = data.toString().trim()
                if (text) api.log('[Frontend-Access-Speed] drive monitor stderr:', text.slice(0, 300))
            })
            child.on('error', err => {
                api.log('[Frontend-Access-Speed] drive monitor failed:', String(err?.message || err))
                finish()
            })
            child.on('close', code => {
                monitorProcess = null
                if (monitorStopped) return
                api.log('[Frontend-Access-Speed] drive monitor exited:', code, '- restarting in 30s')
                monitorRestartTimer = setTimeout(() => {
                    monitorRestartTimer = null
                    if (!monitorStopped) startDriveMonitor(api).catch(() => {})
                }, 30000)
                finish()
            })
            // Do not block HFS startup forever if PowerShell is slow.
            setTimeout(finish, 8000)
        } catch (e) {
            api.log('[Frontend-Access-Speed] cannot start drive monitor:', String(e?.message || e))
            finish()
        }
    })
}

// HFS calls this for every directory entry before sending the list to the browser.
// Returning false removes the entry without ever probing its source.
exports.onDirEntry = ({ node }) => {
    if (!hiddenDrivesEnabled || !onlineReady || !node) return
    const letter = driveLetterOf(node.source)
    if (letter && !onlineDrives.has(letter)) return false
}

function stopSharedDriveMonitor() {
    if (sharedDriveTimer) {
        clearInterval(sharedDriveTimer)
        sharedDriveTimer = null
    }
    sharedDriveMissSince = 0
}

function startSharedDriveMonitor(api) {
    stopSharedDriveMonitor()
    sharedDriveMissSince = Date.now()
    const poll = () => {
        if (!hiddenDrivesEnabled) return
        const snapshot = sharedDriveSnapshot(api)
        if (snapshot?.ready && Array.isArray(snapshot.drives)) {
            applyDriveLetters(snapshot.drives)
            sharedDriveMissSince = Date.now()
            return
        }
        // Disk-monitor may be starting, reloading, or running without passive mode.
        // Fall back to our own reader after a short grace period.
        if (Date.now() - sharedDriveMissSince >= 20_000) {
            stopSharedDriveMonitor()
            startDriveMonitor(api).catch(() => {})
        }
    }
    poll()
    sharedDriveTimer = setInterval(poll, DRIVE_CHECK_SECONDS * 1000)
    sharedDriveTimer.unref?.()
}

function stopDriveMonitor() {
    stopSharedDriveMonitor()
    monitorStopped = true
    onlineReady = false
    if (monitorRestartTimer) {
        clearTimeout(monitorRestartTimer)
        monitorRestartTimer = null
    }
    if (monitorProcess) {
        try { monitorProcess.kill() } catch {}
        monitorProcess = null
    }
}

exports.init = async api => {
    serverApi = api
    const enabled = api.getConfig('serverDriveOptimization') !== false
    hiddenDrivesEnabled = enabled

    await applySeeWithoutProbing(api, enabled)
    if (enabled) {
        if (sharedDriveSnapshot(api) || diskMonitorInstalled(api))
            startSharedDriveMonitor(api)
        else
            await startDriveMonitor(api)
    }

    api.subscribeConfig('serverDriveOptimization', value => {
        const on = value !== false
        if (on === hiddenDrivesEnabled) return
        hiddenDrivesEnabled = on
        applySeeWithoutProbing(api, on).catch(() => {})
        if (on) {
            if (sharedDriveSnapshot(api) || diskMonitorInstalled(api))
                startSharedDriveMonitor(api)
            else
                startDriveMonitor(api).catch(() => {})
        }
        else
            stopDriveMonitor()
    })

    return {
        unload() {
            stopDriveMonitor()
        }
    }
}

const head = `
<script>
(function () {
    const H = window.HFS
    if (!H || !Array.isArray(H.loadScripts) || H.__frontendAccessSpeedApplied) return
    H.__frontendAccessSpeedApplied = true

    const keep = new Set(${JSON.stringify(defaultKeep)}.split(/[\\s,]+/).map(x => x.trim()).filter(Boolean))

    const rawOd = ${JSON.stringify(defaultOnDemand)}
    const onDemand = new Map()
    for (const line of rawOd.split('\\n')) {
        const pos = line.indexOf(':')
        if (pos < 1) continue
        const id = line.slice(0, pos).trim()
        const exts = line.slice(pos + 1).split(/[\\s,]+/).map(x => x.trim().replace(/^\\./, '').toLowerCase()).filter(Boolean)
        if (id && exts.length) onDemand.set(id, new Set(exts))
    }
    const onDemandIds = new Set(onDemand.keys())

    const uiDelay = 120

    // HFS has no frontend plugin-script unload API. Do not reload the page;
    // release only inactive media elements and hidden/closed dialog DOM.
    const IDLE_CLEANUP_MS = ${IDLE_CLEANUP_MINUTES} * 60 * 1000
    {
        let lastActivity = Date.now()
        const isVisible = el => {
            try {
                if (!el) return false
                const r = el.getBoundingClientRect()
                if (!r.width && !r.height) return false
                const cs = getComputedStyle(el)
                return cs.display !== 'none' && cs.visibility !== 'hidden'
            } catch (e) { return false }
        }
        const cleanupIdleElements = () => {
            try {
                for (const el of document.querySelectorAll('.file-show, .file-dialog, .dialog-backdrop')) {
                    if (!isVisible(el)) el.remove()
                }
                const overlayOpen = isVisible(document.querySelector('.music-overlay'))
                for (const m of document.querySelectorAll('video, audio')) {
                    if (!m.paused && !m.ended) continue
                    const show = m.closest('.file-show')
                    const player = m.closest('#mmp-audio')
                    if ((show && isVisible(show)) || (player && isVisible(player))) continue
                    if (overlayOpen && m.tagName === 'AUDIO') continue
                    if (!(m.currentSrc || m.getAttribute('src') || m.srcObject)) continue
                    try {
                        m.pause()
                        m.removeAttribute('src')
                        if ('srcObject' in m) m.srcObject = null
                        for (const s of m.querySelectorAll('source')) s.remove()
                        m.load()
                    } catch (e) {}
                }
            } catch (e) {}
        }
        const resetIdle = () => { lastActivity = Date.now() }
        for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'])
            window.addEventListener(ev, resetIdle, { passive: true })
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) resetIdle()
        })
        setInterval(() => {
            if (Date.now() - lastActivity < IDLE_CLEANUP_MS) return
            lastActivity = Date.now()
            cleanupIdleElements()
        }, 30000)
    }

    const all = H.loadScripts.slice()
    // MusicBroadcast draws its Radio panel meter header through VU-DB-Meter, and
    // VU-DB-Meter declares afterPlugin=Musicplayer. Keep the whole chain early
    // whenever MusicBroadcast is enabled, otherwise the header can miss the
    // Radio panel (especially after the rest of the heavy plugins are deferred).
    if (all.some(p => p.id === 'MusicBroadcast')) {
        for (const id of ['MusicBroadcast', 'Musicplayer', 'VU-DB-Meter']) {
            if (all.some(p => p.id === id)) keep.add(id)
        }
    }
    const pathExt = (() => {
        try {
            const part = location.pathname.split('/').pop() || ''
            const i = part.lastIndexOf('.')
            return i >= 0 ? decodeURIComponent(part.slice(i + 1)).toLowerCase() : ''
        } catch (e) { return '' }
    })()
    const direct = new Set()
    if (pathExt) {
        for (const p of all) {
            if (onDemandIds.has(p.id) && onDemand.get(p.id).has(pathExt)) direct.add(p.id)
        }
    }

    const kept = all.filter(p => keep.has(p.id) || direct.has(p.id))
    const keptIds = new Set(kept.map(p => p.id))
    const deferred = all.filter(p => !keptIds.has(p.id) && !onDemandIds.has(p.id))
    const onDemandPlugins = all.filter(p => onDemandIds.has(p.id) && !keptIds.has(p.id))
    H.loadScripts = kept

    const loaded = new Set(keptIds)
    const loading = new Set()
    let uiTimer = 0

    const uiChanged = () => {
        try { document.dispatchEvent(new Event('hfs.pluginUiChanged')) } catch (e) {}
    }
    const scheduleUi = () => {
        if (uiTimer) return
        uiTimer = setTimeout(() => {
            uiTimer = 0
            uiChanged()
        }, uiDelay)
    }
    const flushUi = () => {
        if (uiTimer) {
            clearTimeout(uiTimer)
            uiTimer = 0
        }
        uiChanged()
    }
    const loadOne = (url, id) => {
        if (typeof H.loadScript === 'function') return H.loadScript(url, { plugin: id })
        return new Promise((resolve, reject) => {
            const s = document.createElement('script')
            s.src = url; s.type = 'text/javascript'; s.setAttribute('plugin', id)
            s.onload = resolve; s.onerror = reject; document.head.appendChild(s)
        })
    }
    const loadPlugin = async p => {
        if (loaded.has(p.id) || loading.has(p.id)) return
        loading.add(p.id)
        try {
            for (const url of p.js || []) {
                try { await loadOne(url, p.id) }
                catch (e) { console.error('Frontend-Access-Speed: failed', p.id, url, e) }
            }
            loaded.add(p.id)
        } finally {
            loading.delete(p.id)
        }
    }
    const loadByGroup = async plugins => {
        const groups = new Map()
        for (const p of plugins) {
            if (!groups.has(p.group)) groups.set(p.group, [])
            groups.get(p.group).push(p)
        }
        for (const g of [...groups.keys()].sort((a, b) => a - b)) {
            await Promise.all(groups.get(g).map(async p => {
                await loadPlugin(p)
                scheduleUi()
            }))
        }
    }

    const listExtensions = list => {
        const exts = new Set()
        for (const e of (Array.isArray(list) ? list : [])) {
            if (!e || e.isFolder) continue
            let ext = e.ext
            if (!ext) {
                const name = String(e.name || e.n || '')
                const i = name.lastIndexOf('.')
                if (i >= 0) ext = name.slice(i + 1)
            }
            if (ext) exts.add(String(ext).replace(/^\\./, '').toLowerCase())
        }
        return exts
    }
    const loadOnDemandForList = async list => {
        if (!onDemandPlugins.length) return
        const exts = listExtensions(list)
        if (!exts.size) return
        const wanted = onDemandPlugins.filter(p => {
            if (loaded.has(p.id) || loading.has(p.id)) return false
            const set = onDemand.get(p.id)
            if (!set) return false
            for (const e of exts) if (set.has(e)) return true
            return false
        })
        if (wanted.length) {
            await loadByGroup(wanted)
            scheduleUi()
        }
    }

    const run = async () => {
        const current = (H.state && H.state.list) || []
        // Feature plugins for the current folder start immediately after the list.
        loadOnDemandForList(current).catch(() => {})
        // Register for SPA folder navigation and later list changes.
        try {
            if (typeof H.onEvent === 'function') {
                H.onEvent('afterList', () => {
                    loadOnDemandForList((H.state && H.state.list) || []).catch(() => {})
                })
            }
        } catch (e) {}
        try {
            if (typeof H.watchState === 'function') {
                H.watchState('list', () => {
                    loadOnDemandForList((H.state && H.state.list) || []).catch(() => {})
                })
            }
        } catch (e) {}
        // Server-side drive presence monitor: reload the list when a drive appears/disappears.
        try {
            if (typeof H.getNotifications === 'function') {
                H.getNotifications('frontendAccessSpeedDrives', event => {
                    if (event === 'drives') {
                        try { H.reloadList() } catch (e) {}
                    }
                })
            }
        } catch (e) {}
        // HFS renders its UI before awaited plugin scripts may finish. Refresh as soon
        // as the kept chain (including MusicBroadcast -> Musicplayer -> VU-DB-Meter)
        // is loaded, so the Radio footer/VU header is available before the long
        // deferred batch finishes.
        const keptUrls = kept.flatMap(p => (p.js || []).map(u => {
            try { return new URL(u, location.href).href } catch (e) { return u }
        }))
        const keptLoaded = new Promise(resolve => {
            const startedAt = performance.now()
            const check = () => {
                let all = true
                try {
                    all = keptUrls.every(u => performance.getEntriesByName(u).length > 0)
                } catch (e) {}
                if (all || performance.now() - startedAt > 2500) resolve()
                else setTimeout(check, 50)
            }
            check()
        })
        keptLoaded.then(() => {
            // The kept scripts can finish before HFS's first footer render. Retry the
            // UI refresh while the page settles so MusicBroadcast's footer app
            // (and its VU header) is mounted before the deferred batch completes.
            for (const delay of [250, 800, 1500, 2500, 4000, 6000])
                setTimeout(flushUi, delay)
        })
        await loadByGroup(deferred)
        try { await H.reloadList?.() } catch (e) {}
        setTimeout(flushUi, 80)
    }
    const start = () => {
        const t0 = performance.now()
        const poll = () => {
            if (document.querySelector('ul.dir > li') || performance.now() - t0 > 600) run()
            else setTimeout(poll, 25)
        }
        poll()
    }
    if (!deferred.length && !onDemandPlugins.length) return
    if (document.readyState === 'complete') start()
    else window.addEventListener('load', start, { once: true })
})()
</script>`

exports.customHtml = { htmlHead: head }
