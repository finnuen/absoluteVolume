/* absoluteVolume — main-domain resolution.
 *
 * Loaded as a plain script by the popup and by the isolated content script, so
 * both agree on exactly one key per site: the main domain (eTLD+1). A level
 * stored for youtube.com therefore covers www.youtube.com, m.youtube.com and
 * music.youtube.com, which is what "based on main domain" means here.
 *
 * A hostname keeps its last two labels unless its tail is one of the multi-label
 * public suffixes below, in which case it keeps one more label:
 *
 *   www.bbc.co.uk       -> bbc.co.uk
 *   music.youtube.com   -> youtube.com
 *   a.github.io         -> a.github.io
 *
 * The list is the practical part of the Public Suffix List, not all of it; a
 * suffix that is missing falls back to the last two labels, which is the right
 * answer for an ordinary country domain and only wrong for one that lives under
 * an unlisted shared host.
 */
(function () {
  'use strict';
  if (globalThis.avDomain) return;

  const MULTI_LABEL = new Set(
    (
      // United Kingdom
      'ac.uk co.uk gov.uk ltd.uk me.uk mod.uk net.uk nhs.uk org.uk plc.uk ' +
      'police.uk sch.uk parliament.uk ' +
      // Commonwealth and friends
      'com.au net.au org.au edu.au gov.au asn.au id.au ' +
      'co.nz net.nz org.nz govt.nz ac.nz geek.nz school.nz ' +
      'co.za org.za net.za gov.za ac.za ' +
      'co.ke or.ke ac.ke go.ke ne.ke sc.ke ' +
      'com.ng net.ng org.ng gov.ng edu.ng ' +
      'co.tz or.tz ac.tz go.tz ' +
      'co.ug co.bw co.zw co.zm co.mz co.ao ' +
      'com.gh com.et ' +
      'com.pk net.pk org.pk gov.pk edu.pk ' +
      'com.bd net.bd org.bd gov.bd edu.bd ' +
      'com.lk com.mm com.kh com.la com.bn com.np org.np net.np gov.np edu.np ' +
      // East and South-East Asia
      'co.jp ne.jp or.jp ac.jp go.jp ed.jp gr.jp lg.jp ' +
      'co.kr ne.kr or.kr re.kr go.kr ac.kr ' +
      'com.cn net.cn org.cn gov.cn edu.cn ac.cn ' +
      'com.tw net.tw org.tw idv.tw gov.tw edu.tw ' +
      'com.hk net.hk org.hk gov.hk edu.hk idv.hk ' +
      'com.sg net.sg org.sg gov.sg edu.sg per.sg ' +
      'com.my net.my org.my gov.my edu.my ' +
      'com.ph net.ph org.ph gov.ph edu.ph ' +
      'com.vn net.vn org.vn gov.vn edu.vn ' +
      'co.th in.th or.th ac.th go.th mi.th net.th ' +
      'co.id or.id web.id ac.id go.id sch.id my.id biz.id ' +
      'com.mo com.tl ' +
      // South Asia and the Middle East
      'co.in net.in org.in firm.in gen.in ind.in ac.in gov.in edu.in ' +
      'com.ae net.ae org.ae gov.ae ac.ae sch.ae ' +
      'com.sa net.sa org.sa gov.sa edu.sa med.sa sch.sa ' +
      'com.qa com.kw com.bh com.om com.jo com.lb ' +
      'co.il org.il net.il ac.il gov.il muni.il ' +
      'co.ir ac.ir org.ir net.ir gov.ir sch.ir ' +
      // Europe
      'com.tr net.tr org.tr gov.tr edu.tr av.tr bel.tr ' +
      'com.gr org.gr net.gr edu.gr gov.gr ' +
      'com.es org.es nom.es gob.es edu.es ' +
      'co.at or.at ac.at gv.at ' +
      'com.pl net.pl org.pl gov.pl edu.pl ' +
      'com.ua net.ua org.ua gov.ua edu.ua in.ua kiev.ua ' +
      'com.ru net.ru org.ru msk.ru spb.ru ' +
      'com.ge net.ge org.ge edu.ge gov.ge ' +
      'com.az net.az org.az gov.az edu.az ' +
      'com.cy com.mt com.mk com.al com.ba ' +
      'co.hu org.hu com.pt ' +
      // Americas
      'com.br net.br org.br gov.br edu.br ' +
      'com.mx net.mx org.mx gob.mx edu.mx ' +
      'com.ar net.ar org.ar gob.ar edu.ar ' +
      'com.co net.co org.co gov.co edu.co ' +
      'com.pe net.pe org.pe gob.pe edu.pe ' +
      'com.ve com.ec com.uy com.py com.bo com.do com.gt com.sv com.hn com.ni com.pa com.cr ' +
      'com.af com.ag com.ai com.aw com.bb com.bz com.cu com.dm com.gd com.gy com.jm ' +
      'com.kn com.lc com.ms com.tt com.vc ' +
      // Shared hosts: each subdomain here is somebody else's site
      'github.io githubusercontent.com gitlab.io bitbucket.io ' +
      'blogspot.com blogspot.co.uk blogger.com ' +
      'wordpress.com tumblr.com wixsite.com squarespace.com weebly.com ' +
      'webflow.io carrd.co framer.app notion.site typedream.app ' +
      'pages.dev workers.dev netlify.app netlify.com vercel.app now.sh ' +
      'herokuapp.com web.app firebaseapp.com appspot.com ' +
      'azurewebsites.net azurestaticapps.net cloudapp.azure.com ' +
      's3.amazonaws.com cloudfront.net storage.googleapis.com ' +
      'glitch.me repl.co replit.app replit.dev surge.sh ' +
      'onrender.com fly.dev railway.app render.com deno.dev ' +
      'readthedocs.io gitbook.io ' +
      'ngrok.io ngrok.app trycloudflare.com lhr.life localtunnel.me ' +
      'duckdns.org ddns.net hopto.org sytes.net zapto.org no-ip.org ' +
      'uk.com eu.com gb.com us.com za.com br.com cn.com de.com hu.com ' +
      'jpn.com ru.com sa.com se.com uk.net gb.net eu.org us.org ' +
      'co.de co.no co.com'
    )
      .split(/\s+/)
      .filter(Boolean)
  );

  const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

  /** The main domain of a hostname, lowercased. Empty string when there is none. */
  function mainDomain(hostname) {
    if (!hostname) return '';
    let host = String(hostname).trim().toLowerCase();
    while (host.length > 0 && host.charCodeAt(host.length - 1) === 46 /* . */) host = host.slice(0, -1);
    if (!host) return '';
    if (host.charCodeAt(0) === 91 /* [ */ || host.indexOf(':') !== -1) return host; // IPv6 literal
    if (IPV4.test(host)) return host;

    const parts = host.split('.');
    const count = parts.length;
    if (count <= 2) return host;

    const maxSuffix = Math.min(count, 4);
    for (let take = maxSuffix; take >= 2; take--) {
      const suffix = parts.slice(count - take).join('.');
      if (!MULTI_LABEL.has(suffix)) continue;
      return take === count ? host : parts.slice(count - take - 1).join('.');
    }
    return parts.slice(count - 2).join('.');
  }

  /** The main domain of a URL, or '' for anything that is not http(s). */
  function domainOfUrl(url) {
    if (typeof url !== 'string' || !url) return '';
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      return mainDomain(parsed.hostname);
    } catch (_) {
      return '';
    }
  }

  globalThis.avDomain = { mainDomain, domainOfUrl, MULTI_LABEL };
})();
