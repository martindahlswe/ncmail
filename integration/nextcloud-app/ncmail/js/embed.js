/* Connects Nextcloud's page to the mail app in the frame: hands it a signed token for the signed-in user, renews it, and passes on theme and links. */
(function () {
	'use strict'
	const wrap = document.getElementById('ncmail-wrap')
	const frame = document.getElementById('ncmail-frame')
	if (!wrap || !frame) return
	const origin = wrap.dataset.origin
	const open = JSON.parse(wrap.dataset.open || '{}')
	const csrf = () => document.head.dataset.requesttoken || ''
	const send = (msg) => frame.contentWindow && frame.contentWindow.postMessage(msg, origin)

	const fetchToken = async () => {
		try {
			const r = await fetch(wrap.dataset.tokenUrl, { headers: { requesttoken: csrf(), 'OCS-APIRequest': 'true' }, credentials: 'same-origin' })
			return r.ok ? (await r.json()).token || null : null
		} catch (e) { return null }
	}
	// The frame's first hello needs a token: ask for it now, while the frame is still loading, instead of after it asks. It stays in
	// this page and is only ever posted to the frame (at the Mail origin, below) once that says hello. A token lasts a minute and is
	// usable once, so this one is used for one answer only, and only while it is less than half a minute old.
	let early = { at: Date.now(), token: fetchToken() }
	const fresh = (e) => Date.now() - e.at < 30000
	async function sendToken() {
		const e = early
		early = null
		let token = e && fresh(e) ? await e.token : null
		if (token && !fresh(e)) token = null
		if (!token) token = await fetchToken()
		send(token ? { type: 'ncmail:token', token } : { type: 'ncmail:no-session' }) // no token: the Nextcloud session has ended, Mail ends with it
	}
	function sendTheme() {
		const themes = (document.body.dataset.themes || '').split(',')
		// (a page without Nextcloud's header, as a message window, names no theme: it follows the system then)
		const auto = themes.includes('default') || !themes.some(Boolean)
		const dark = themes.includes('dark') || themes.includes('dark-highcontrast')
			|| (auto && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
		send({ type: 'ncmail:theme', dark, themes })
	}
	async function link() {
		try { await fetch(wrap.dataset.linkUrl, { method: 'POST', headers: { requesttoken: csrf(), 'OCS-APIRequest': 'true' }, credentials: 'same-origin' }) } catch (e) { /* the manual Connect button remains */ }
		send({ type: 'ncmail:link-done' })
	}

	// "Open in new window" in Mail: this page, for that message alone. Opened from here (not by the frame) so that it is
	// Nextcloud's page, whose frame signs in as this one does; the click in the frame lets this page open a window too.
	function openWindow(id) {
		if (typeof id !== 'string' || !/^[0-9]+$/.test(id)) return
		const url = new URL(window.location.href)
		url.search = '?message=' + id + '&window=1'
		url.hash = ''
		const w = window.open(url.toString(), 'ncmail-message-' + id, 'popup,width=900,height=760')
		send({ type: w ? 'ncmail:window-opened' : 'ncmail:window-blocked' })
	}

	window.addEventListener('message', (e) => {
		if (e.origin !== origin || e.source !== frame.contentWindow || !e.data || typeof e.data.type !== 'string') return
		switch (e.data.type) {
		case 'ncmail:hello': sendTheme(); sendToken(); break
		case 'ncmail:token-request': sendToken(); break
		case 'ncmail:ready': sendTheme(); if (Object.keys(open).length) send({ type: 'ncmail:navigate', open }); break
		case 'ncmail:need-link': link(); break
		case 'ncmail:open-window': openWindow(e.data.message); break
		// (only the page that is a message's window, never Mail's own page)
		case 'ncmail:close-window': if (new URL(window.location.href).searchParams.get('window') === '1') window.close(); break
		}
	})
	// follow Nextcloud's light/dark switch
	if (window.matchMedia) window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', sendTheme)
	new MutationObserver(sendTheme).observe(document.body, { attributes: true, attributeFilter: ['data-themes'] })
})()
