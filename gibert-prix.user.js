// ==UserScript==
// @name         Gibert · relevé des prix instantané
// @namespace    scanner-isbn
// @version      1.1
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
   les ajoute au panier Gibert (comme tu le ferais à la main), lit le prix estimé
   et l'envoie au Sheet. Ensuite elle range le panier : elle y garde les livres que
   l'app destine à Gibert (meilleur prix) et en retire ceux qu'elle avait ajoutés
   et que l'app destine à Momox ou met en attente. Elle ne touche jamais aux articles
   que tu as ajoutés toi-même. Aucune vente n'est jamais validée. */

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
        var ajoutes = [];
        isbns.forEach(function (i) {
          if (apres[i]) {
            prix.push({ isbn: i, gibert: apres[i].prix });
            if (!avant[i]) ajoutes.push(i);
          } else {
            prix.push({ isbn: i, gibert: null, detail: 'Gibert : produit non repris (refusé à l\'ajout)' });
          }
        });
        return { prix: prix, ajoutes: ajoutes };
      });
  }
  function retirer(liens) {
    return liens.reduce(function (p, u) { return p.then(function () { return fetch(u, { credentials: 'include' }); }); }, Promise.resolve());
  }

  /* ---------- Rangement du panier ---------- */
  function lireListe(cle) { try { return JSON.parse(GM_getValue(cle, '[]')) || []; } catch (e) { return []; } }
  function ecrireListe(cle, a) { GM_setValue(cle, JSON.stringify(a)); }

  /* Met le panier Gibert en accord avec l'app. Retourne un petit texte d'état. */
  function ranger(post) {
    var mine = lireListe('mine');
    var skip = lireListe('skip');
    return post({ act: 'gib_sync' }).then(function (r) {
      if (!r || r.error || !r.want) throw new Error('sync');
      var want = r.want;
      return get('/sao').then(function (h) {
        var panier = parseBasket(h);
        var retire = 0;
        var enleves = [];
        // 1. ce que j'avais ajouté et que l'app ne veut plus chez Gibert
        var suivants = [];
        mine.forEach(function (i) {
          if (!panier[i]) { if (skip.indexOf(i) < 0) skip.push(i); return; } // retiré à la main : on n'y touche plus
          if (want.indexOf(i) < 0 && panier[i].del) { enleves.push(panier[i].del); retire++; } else suivants.push(i);
        });
        // 2. ce que l'app veut chez Gibert et qui n'est pas dans le panier
        var manque = want.filter(function (i) { return !panier[i] && skip.indexOf(i) < 0; }).slice(0, 10);
        // les « voulus » qui ne sont plus à ignorer
        skip = skip.filter(function (i) { return want.indexOf(i) >= 0; });
        return retirer(enleves).then(function () {
          if (!manque.length) return { ajoute: 0, refuse: 0 };
          return releverGibert(manque).then(function (res) {
            res.ajoutes.forEach(function (i) { if (suivants.indexOf(i) < 0) suivants.push(i); });
            return { ajoute: res.ajoutes.length, refuse: manque.length - res.ajoutes.length };
          });
        }).then(function (b) {
          ecrireListe('mine', suivants);
          ecrireListe('skip', skip);
          return { retire: retire, ajoute: b.ajoute, refuse: b.refuse };
        });
      });
    });
  }

  /* ---------- Boucle ---------- */
  function demarrer(post, badge) {
    var occupe = false;
    var compteur = 0;
    function dit(t) { badge(t); }
    function texteRange(b) {
      var t = 'Panier Gibert à jour';
      if (b.ajoute || b.retire) t += ' (+' + b.ajoute + ' / -' + b.retire + ')';
      if (b.refuse) t += ' · ' + b.refuse + ' refusé(s) à l\'ajout (plafond ?)';
      return t;
    }
    function tour() {
      if (occupe) return;
      occupe = true;
      compteur++;
      var fait = false;
      post({ act: 'gib_pending' }).then(function (p) {
        if (p && p.error) { GM_deleteValue('k'); throw new Error('cle'); }
        var liste = (p && p.pending) || [];
        if (!liste.length) {
          if (compteur % 12 !== 1) { dit('Relevé Gibert actif · rien à faire'); return; }
          return ranger(post).then(function (b) { dit('Relevé Gibert actif · ' + texteRange(b)); });
        }
        liste = liste.slice(0, 10);
        dit('Relevé Gibert : ' + liste.length + ' livre(s)…');
        return releverGibert(liste).then(function (res) {
          var mine = lireListe('mine');
          res.ajoutes.forEach(function (i) { if (mine.indexOf(i) < 0) mine.push(i); });
          ecrireListe('mine', mine);
          return post({ act: 'gib_save', prix: res.prix }).then(function (s) {
            return ranger(post).then(function (b) {
              dit('Relevé Gibert : ' + ((s && s.saved) || 0) + ' prix écrit(s) · ' + texteRange(b));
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
