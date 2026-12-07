// ==UserScript==
// @name         Gibert · relevé des prix instantané
// @namespace    scanner-isbn
// @version      1.0
// @description  Relève les prix Gibert des livres scannés (Sheet Inventaire_Vente_Livres) quand cette page est ouverte.
// @match        https://www.gibert.com/sao*
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @connect      script.google.com
// @connect      script.googleusercontent.com
// ==/UserScript==

/* Principe : toutes les 5 secondes, demande à l'app la liste des ISBN sans prix Gibert,
   les ajoute au panier Gibert (comme tu le ferais à la main), lit le prix estimé,
   retire du panier les articles qu'elle vient d'ajouter (jamais les autres),
   puis envoie les prix au Sheet. Aucune vente n'est jamais validée. */

(function () {
  'use strict';

  var EXEC = 'https://script.google.com/macros/s/AKfycbxGIqlUr2hTbgOrOWkCN8fs1-NXbAjpV2qJo1duln-INZbiCxvZix-yweFruLWoyPuD/exec';
  var PAUSE = 5000;

  /* ---------- Partie « parler à l'app » (la seule qui dépend de Tampermonkey) ---------- */
  function makePost() {
    return function (o) {
      return new Promise(function (resolve, reject) {
        var key = GM_getValue('k', '');
        GM_xmlhttpRequest({
          method: 'POST',
          url: EXEC,
          data: JSON.stringify(Object.assign({ k: key }, o)),
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          timeout: 30000,
          onload: function (r) {
            try { resolve(JSON.parse(r.responseText)); } catch (e) { reject(new Error('reponse')); }
          },
          onerror: function () { reject(new Error('reseau')); },
          ontimeout: function () { reject(new Error('delai')); }
        });
      });
    };
  }

  /* ---------- Partie Gibert (testable seule) ---------- */
  function rowsOf(doc) {
    var out = [];
    doc.querySelectorAll('[class*=product-image-container]').forEach(function (x) {
      var row = x.closest('tr') || x.closest('li') || x.parentElement.parentElement.parentElement;
      if (row && out.indexOf(row) < 0) out.push(row);
    });
    return out;
  }
  function textOf(row) {
    var c = row.cloneNode(true);
    c.querySelectorAll('script,style').forEach(function (n) { n.remove(); });
    return c.textContent.replace(/\s+/g, ' ').trim();
  }
  function parseBasket(html) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var items = {};
    rowsOf(doc).forEach(function (row) {
      var m = textOf(row).match(/(97[89]\d{10})\s+(\d[\d\s]*,\d{2})\s*€/);
      if (!m) return;
      var del = row.querySelector('a[href*="productDelete"]');
      items[m[1]] = { prix: parseFloat(m[2].replace(/\s/g, '').replace(',', '.')), del: del ? del.href : null };
    });
    return items;
  }
  function get(url) { return fetch(url, { credentials: 'include' }).then(function (r) { return r.text(); }); }

  function releverGibert(isbns) {
    var form = document.querySelector('form[action*="productAdd"]');
    if (!form) return Promise.reject(new Error('formulaire'));
    var fk = form.querySelector('input[name=form_key]').value;
    var avant;
    return get('/sao').then(function (h) {
      avant = parseBasket(h);
      var body = new URLSearchParams();
      body.set('codes', isbns.join(';'));
      body.set('form_key', fk);
      return fetch(form.action, { method: 'POST', body: body, credentials: 'include' });
    }).then(function (r) { return r.text(); })
      .then(function () { return get('/sao'); })
      .then(function (h) {
        var apres = parseBasket(h);
        var prix = [];
        var suppr = [];
        isbns.forEach(function (i) {
          if (apres[i]) {
            prix.push({ isbn: i, gibert: apres[i].prix });
            if (!avant[i] && apres[i].del) suppr.push(apres[i].del);
          } else {
            prix.push({ isbn: i, gibert: null, detail: 'Gibert : produit non repris (refusé à l\'ajout)' });
          }
        });
        return { prix: prix, suppr: suppr };
      });
  }
  function retirer(liens) {
    return liens.reduce(function (p, u) { return p.then(function () { return fetch(u, { credentials: 'include' }); }); }, Promise.resolve());
  }

  /* ---------- Boucle ---------- */
  function demarrer(post, badge) {
    var occupe = false;
    function dit(t) { badge(t); }
    function tour() {
      if (occupe) return;
      occupe = true;
      post({ act: 'gib_pending' }).then(function (p) {
        if (p && p.error) { GM_deleteValue('k'); throw new Error('cle'); }
        var liste = (p && p.pending) || [];
        if (!liste.length) { dit('Relevé Gibert actif · rien à faire'); return; }
        liste = liste.slice(0, 10);
        dit('Relevé Gibert : ' + liste.length + ' livre(s)…');
        return releverGibert(liste).then(function (res) {
          return post({ act: 'gib_save', prix: res.prix }).then(function (s) {
            return retirer(res.suppr).then(function () {
              dit('Relevé Gibert : ' + ((s && s.saved) || 0) + ' prix écrit(s)');
            });
          });
        });
      }).catch(function (e) {
        dit('Relevé Gibert : ' + (e.message === 'cle' ? 'clé refusée, recharge la page' : 'erreur (' + e.message + '), nouvel essai'));
      }).then(function () { occupe = false; setTimeout(tour, PAUSE); });
    }
    tour();
  }

  function creerBadge() {
    var b = document.createElement('div');
    b.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;background:#111;color:#fff;font:12px/1.3 system-ui,sans-serif;padding:8px 10px;border-radius:6px;opacity:.9;max-width:70vw';
    b.textContent = 'Relevé Gibert…';
    document.body.appendChild(b);
    return function (t) { b.textContent = t; };
  }

  function init() {
    if (!GM_getValue('k', '')) {
      var k = window.prompt('Relevé Gibert : tape la clé du relevé des prix (une seule fois).');
      if (!k) return;
      GM_setValue('k', k.trim());
    }
    demarrer(makePost(), creerBadge());
  }

  if (typeof GM_getValue === 'function') init();
  else window.__gibertTest = { releverGibert: releverGibert, retirer: retirer, parseBasket: parseBasket };
})();
