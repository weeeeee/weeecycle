/**
 * WeeeCycle calendar bookings -> workshop CMS.
 * Run in a standalone Apps Script project under steve@weeecycle.net.
 * Enable Services > Google Calendar API.
 * Add Script Property CALENDAR_SYNC_SECRET (same value as Railway).
 * Optional Script Property SYNC_FROM: ISO date/time with timezone.
 * Run previewCalendarSync to check recognition without changing anything.
 * Run setupCalendarSync once to install the 10-minute trigger.
 * This script only reads Google Calendar.
 */
var WCS_CALENDAR = 'steve@weeecycle.net';
var WCS_API = 'https://weeecycle-production.up.railway.app/api/calendar-sync';
var WCS_STATE = 'WCS_SYNC_STATE';
var WCS_FROM = 'WCS_STARTED_AT';

function wcsPlain_(value) {
  return String(value || '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|li|tr)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[\u2018\u2019]/g, "'");
}

function wcsIsBooking_(event) {
  if (!event || event.recurrence || event.recurringEventId) return false;
  if (event.organizer && event.organizer.email &&
      String(event.organizer.email).toLowerCase() !== WCS_CALENDAR) return false;
  var title = String(event.summary || '').replace(/[\u2010-\u2015]/g, '-');
  var desc = wcsPlain_(event.description);
  var matchesTitle = /we{2,}cycle\s+bike\s+drop[- ]off(?:\s*,\s*pickup\s+or\s+donation|\s+or\s+pickup)/i.test(title);
  if (!matchesTitle) return false;
  var hasFields = /what(?:'s| is) the issue|\b(?:visit type|first name)\s*:/i.test(desc);
  var hasGuests = (event.attendees || []).some(function (a) {
    return !a.resource && !a.organizer && String(a.email || '').toLowerCase() !== WCS_CALENDAR;
  });
  return hasFields || hasGuests;
}

function wcsPayload_(event) {
  var guests = (event.attendees || []).filter(function (a) {
    return !a.resource && !a.organizer && String(a.email || '').toLowerCase() !== WCS_CALENDAR;
  });
  var guest = guests[0] || {};
  return {
    eventId: event.id,
    status: event.status === 'tentative' ? 'tentative' : 'confirmed',
    updated: event.updated || null,
    title: event.summary || '',
    description: event.description || '',
    start: event.start && event.start.dateTime || '',
    end: event.end && event.end.dateTime || '',
    name: guest.displayName || '',
    email: guest.email || ''
  };
}

function wcsRequest_(method, suffix, payload) {
  var secret = PropertiesService.getScriptProperties().getProperty('CALENDAR_SYNC_SECRET');
  if (!secret || secret.length < 32) throw new Error('Set CALENDAR_SYNC_SECRET to the same long password used on Railway.');
  var options = {
    method: method,
    headers: { 'X-Calendar-Sync-Secret': secret },
    muteHttpExceptions: true,
    followRedirects: false
  };
  if (payload) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(payload);
  }
  var response = UrlFetchApp.fetch(WCS_API + (suffix || ''), options);
  var code = response.getResponseCode();
  if (code < 200 || code >= 300) {
    throw new Error('WeeeCycle calendar sync returned HTTP ' + code + '. It will retry on the next run.');
  }
  var body;
  try { body = JSON.parse(response.getContentText()); }
  catch (err) { throw new Error('WeeeCycle calendar sync returned an invalid response.'); }
  return body;
}

function wcsErrorMatches_(err, codes) {
  var text = String(err && (err.message || err) || '');
  if (codes.indexOf(410) >= 0 && /\b410\b|fullSyncRequired|sync token is no longer valid|sync token.*expired/i.test(text)) return true;
  if (codes.indexOf(404) >= 0 && /\b404\b|not found/i.test(text)) return true;
  return false;
}

function wcsEligible_(event, from) {
  if (!event.start || !event.start.dateTime || !event.end || !event.end.dateTime) return false;
  if (Date.parse(event.end.dateTime) >= Date.now()) return true;
  return !!event.created && Date.parse(event.created) >= Date.parse(from);
}

function wcsGet_(id) {
  try {
    return Calendar.Events.get(WCS_CALENDAR, id);
  } catch (err) {
    if (wcsErrorMatches_(err, [404, 410])) return { id: id, status: 'cancelled' };
    throw err;
  }
}

function syncCalendarBookings() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    wcsRun_();
  } finally {
    lock.releaseLock();
  }
}

function wcsRun_() {
  var props = PropertiesService.getScriptProperties();
  var from = props.getProperty('SYNC_FROM') || props.getProperty(WCS_FROM);
  if (!from) {
    from = new Date().toISOString();
    props.setProperty(WCS_FROM, from);
  }
  var state = JSON.parse(props.getProperty(WCS_STATE) || '{}');
  var known = null;
  var seen = {};
  var resets = 0;
  var started = Date.now();

  function outOfTime() { return Date.now() - started > 4 * 60 * 1000; }
  function save() { props.setProperty(WCS_STATE, JSON.stringify(state)); }
  function loadKnown() {
    if (!known) {
      known = {};
      var data = wcsRequest_('get', '/known');
      (data.events || []).forEach(function (e) { known[e.eventId] = e.status; });
    }
    return known;
  }
  function send(payload) { return wcsRequest_('post', '', payload); }
  function cancel(event) {
    send({ eventId: event.id, status: 'cancelled', updated: event.updated || null });
    if (known) known[event.id] = 'cancelled';
  }

  while (!state.reconciling) {
    var params = { maxResults: 250, singleEvents: false, showDeleted: true };
    if (state.syncToken) params.syncToken = state.syncToken;
    if (state.pageToken) params.pageToken = state.pageToken;

    var response;
    try {
      response = Calendar.Events.list(WCS_CALENDAR, params);
    } catch (err) {
      if (wcsErrorMatches_(err, [410]) && (state.syncToken || state.pageToken) && resets < 1) {
        resets++;
        state = {};
        seen = {};
        save();
        continue;
      }
      throw err;
    }

    var items = response.items || [];
    for (var i = 0; i < items.length; i++) {
      var event = items[i];
      if (event.status === 'cancelled') {
        if (loadKnown()[event.id] === 'active') cancel(event);
        continue;
      }
      if (!event.start || !event.start.dateTime || !event.end || !event.end.dateTime) continue;

      var recognized = wcsIsBooking_(event);
      var tracked = recognized && loadKnown()[event.id];
      if (!recognized) {
        tracked = loadKnown()[event.id];
      }
      if (!recognized && !tracked) continue;
      if (!tracked && !wcsEligible_(event, from)) continue;

      send(wcsPayload_(event));
      loadKnown()[event.id] = 'active';
      seen[event.id] = true;
    }

    var incremental = !!(state.syncToken || state.incremental);
    if (response.nextPageToken) {
      state.pageToken = response.nextPageToken;
      state.incremental = incremental;
      save();
      if (outOfTime()) return;
      continue;
    }
    if (!response.nextSyncToken) throw new Error('Google Calendar did not return a sync token.');

    if (!incremental) {
      state = { reconciling: true, pendingToken: response.nextSyncToken, afterId: null };
      save();
    } else {
      props.setProperty(WCS_STATE, JSON.stringify({ syncToken: response.nextSyncToken }));
      return;
    }
  }

  var list = loadKnown();
  var ids = Object.keys(list);
  var begin = state.afterId ? ids.indexOf(state.afterId) + 1 : 0;
  for (var j = begin; j < ids.length; j++) {
    var id = ids[j];
    if (list[id] === 'active' && !seen[id]) {
      if (outOfTime()) {
        save();
        return;
      }
      var current = wcsGet_(id);
      if (current.status === 'cancelled') cancel(current);
      else if (current.start && current.start.dateTime && current.end && current.end.dateTime) {
        send(wcsPayload_(current));
      }
    }
    state.afterId = id;
  }
  props.setProperty(WCS_STATE, JSON.stringify({ syncToken: state.pendingToken }));
}

function previewCalendarSync() {
  var count = 0, recognized = 0, pageToken = null;
  do {
    var params = {
      timeMin: new Date().toISOString(),
      singleEvents: true,
      maxResults: 250
    };
    if (pageToken) params.pageToken = pageToken;
    var response = Calendar.Events.list(WCS_CALENDAR, params);
    (response.items || []).forEach(function (event) {
      count++;
      if (wcsIsBooking_(event)) {
        recognized++;
        var p = wcsPayload_(event);
        var d = wcsPlain_(p.description);
        console.log('Booking found. Has answer label: ' + /what(?:'s| is) the issue/i.test(d)
          + '; has attendee email: ' + !!p.email
          + '; has visit type: ' + /visit type/i.test(d));
      }
    });
    pageToken = response.nextPageToken || null;
  } while (pageToken);
  console.log('Upcoming events checked: ' + count + '; booking events recognized: ' + recognized);
}

function setupCalendarSync() {
  var props = PropertiesService.getScriptProperties();
  var secret = props.getProperty('CALENDAR_SYNC_SECRET');
  if (!secret || secret.length < 32) throw new Error('Add CALENDAR_SYNC_SECRET in Project Settings first.');
  Calendar.Events.list(WCS_CALENDAR, { maxResults: 1 });
  wcsRequest_('get', '/known');
  if (!props.getProperty(WCS_FROM)) props.setProperty(WCS_FROM, new Date().toISOString());

  var existing = ScriptApp.getProjectTriggers().filter(function (t) {
    return t.getHandlerFunction() === 'syncCalendarBookings';
  });
  existing.forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('syncCalendarBookings').timeBased().everyMinutes(10).create();
  syncCalendarBookings();
}
