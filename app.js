(() => {
  const $ = (id) => document.getElementById(id);
  const modal = $('connectionModal');
  const eventItems = [];
  let client = null;
  let trackerMarker = null;
  let incidentMarkers = [];
  let currentLatLng = null;
  let lastFixTime = 0;
  let deviceId = '';
  let hasTrackerMessage = false;

  const map = L.map('map', { zoomControl: false, scrollWheelZoom: false }).setView([22, 80], 4);
  document.querySelector('.eyebrow').innerHTML = `<span class="eyebrow-dot"></span>${new Intl.DateTimeFormat('en', { weekday: 'long', month: 'long', day: 'numeric' }).format(new Date()).toUpperCase()}`;
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors'
  }).addTo(map);
  L.control.zoom({ position: 'bottomright' }).addTo(map);

  const trackerIcon = L.divIcon({
    className: '',
    html: '<div class="tracker-marker"><span>⌖</span></div>',
    iconSize: [38, 38],
    iconAnchor: [19, 35],
    popupAnchor: [0, -34]
  });
  const incidentIcon = L.divIcon({
    className: '',
    html: '<div class="incident-marker">!</div>',
    iconSize: [30, 30],
    iconAnchor: [15, 15]
  });

  function setConnectionState(state, detail = '') {
    const online = state === 'online';
    const trackerOnline = online && hasTrackerMessage;
    $('deviceStatus').className = `status-pill ${online ? 'online' : 'offline'}`;
    $('deviceStatus').innerHTML = `<i></i> ${trackerOnline ? 'Device online' : online ? 'Broker online' : state === 'connecting' ? 'Connecting' : 'Offline'}`;
    $('deviceSubtext').textContent = detail || (trackerOnline ? 'Receiving live tracker messages' : online ? 'Broker connected; waiting for tracker data' : 'Waiting for an MQTT message');
    $('detailConnection').textContent = trackerOnline ? 'DEVICE ONLINE' : online ? 'BROKER ONLINE' : state === 'connecting' ? 'CONNECTING' : 'DISCONNECTED';
    $('detailConnection').className = `details-tag ${online ? 'connected' : ''}`;
    $('liveIndicator').className = `live-indicator ${online ? 'connected' : ''}`;
    $('liveIndicator').innerHTML = `<i></i> ${online ? 'LIVE' : state === 'connecting' ? 'CONNECTING' : 'WAITING'}`;
    $('feedStatus').textContent = online ? 'Receiving MQTT messages' : state === 'connecting' ? 'Connecting to MQTT broker' : 'Listening for device events';
    $('feedStatus').previousElementSibling.className = `feed-pulse ${online ? 'active' : ''}`;
    $('mapState').textContent = currentLatLng ? (online ? 'Live position' : 'Last known') : 'Awaiting location';
    $('bannerTitle').textContent = trackerOnline ? 'Tracker is online and sending data' : online ? 'Dashboard connected to MQTT' : state === 'connecting' ? 'Connecting to MQTT broker' : 'Dashboard is not connected';
    $('bannerDescription').textContent = trackerOnline ? 'Live messages are arriving from your ESP32 tracker.' : online ? `Waiting for ${deviceId || 'your ESP32 tracker'} to publish location and motion data.` : state === 'connecting' ? 'Opening a secure connection to your MQTT broker.' : 'Connect this dashboard to your MQTT broker. Tracker readings appear after the ESP32 publishes them.';
    $('bannerConnect').innerHTML = online ? 'Manage connection <span>→</span>' : 'Set up connection <span>→</span>';
    if (detail && !online && state !== 'connecting') $('formError').textContent = detail;
  }

  function valueAt(object, paths) {
    for (const path of paths) {
      let value = object;
      for (const part of path.split('.')) value = value == null ? undefined : value[part];
      if (value !== undefined && value !== null && value !== '') return value;
    }
    return undefined;
  }

  function updateLocation(data) {
    const latValue = valueAt(data, ['lat', 'latitude', 'location.lat', 'gps.lat', 'gps.latitude']);
    const lngValue = valueAt(data, ['lng', 'lon', 'longitude', 'location.lng', 'location.lon', 'gps.lng', 'gps.longitude']);
    const lat = Number(latValue);
    const lng = Number(lngValue);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return false;

    currentLatLng = [lat, lng];
    lastFixTime = Date.now();
    const formatted = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
    const satellites = valueAt(data, ['satellites', 'gps.satellites', 'gps.sats']);
    const accuracy = valueAt(data, ['accuracy', 'accuracyMeters', 'gps.accuracy']);

    $('gpsFix').textContent = 'Valid';
    $('gpsNote').textContent = 'Coordinates received from tracker';
    $('coordValue').textContent = formatted;
    $('coordAge').textContent = 'Updated just now';
    $('satelliteCount').textContent = satellites === undefined ? '—' : `${satellites} tracked`;
    $('accuracyValue').textContent = accuracy === undefined ? '—' : `±${Math.round(Number(accuracy))} m`;
    $('mapCoordinates').textContent = formatted;
    $('detailCoords').textContent = formatted;
    $('detailSatellites').textContent = satellites === undefined ? 'Not reported' : String(satellites);
    $('mapCaption').textContent = `Tracker position received at ${new Date().toLocaleTimeString()}.`;
    $('copyCoordinates').disabled = false;
    $('mapState').textContent = 'Live position';

    if (!trackerMarker) {
      trackerMarker = L.marker(currentLatLng, { icon: trackerIcon }).addTo(map);
    } else {
      trackerMarker.setLatLng(currentLatLng);
    }
    trackerMarker.bindPopup(`<b>${escapeHtml(deviceId || 'Bag tracker')}</b><br>${formatted}<br>GPS fix received just now`);
    if (!$('map').dataset.hasCentered) {
      map.setView(currentLatLng, 16);
      $('map').dataset.hasCentered = 'true';
    }
    $('navDeviceCount').textContent = '1';
    return true;
  }

  function isAlert(data, topic) {
    const text = [
      topic,
      valueAt(data, ['event', 'type', 'state', 'alert', 'message', 'status'])
    ].filter(Boolean).join(' ').toLowerCase();
    return /accident|crash|impact|fall_detected|possible.?fall|emergency|sos|panic/.test(text);
  }

  function addAlert(data) {
    const rawTime = valueAt(data, ['timestamp', 'time', 'createdAt', 'eventTime']);
    const eventDate = rawTime ? new Date(rawTime) : new Date();
    const happenedAt = Number.isNaN(eventDate.getTime()) ? new Date() : eventDate;
    const alertTypeText = String(valueAt(data, ['event', 'type', 'state', 'alert']) || '');
    const isSos = /sos|panic/i.test(alertTypeText);
    const message = valueAt(data, ['message', 'description']) || (isSos ? 'SOS panic alert' : 'Possible accident detected');
    const accel = valueAt(data, ['accelG', 'impactG', 'impact', 'acceleration']);
    const gyro = valueAt(data, ['gyroDps', 'rotationDps', 'rotation']);
    const id = valueAt(data, ['eventId', 'requestId', 'id']) || `${happenedAt.getTime()}-${eventItems.length}`;
    if (eventItems.some((item) => item.id === String(id))) return;

    const event = { id: String(id), date: happenedAt, message: String(message), data };
    eventItems.unshift(event);
    renderEvents();
    $('alertCount').textContent = String(eventItems.length);
    $('latestEventTime').textContent = happenedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    $('detailMotion').textContent = isSos ? 'SOS requested' : [accel !== undefined ? `${accel} g` : '', gyro !== undefined ? `${gyro}°/s` : 'Possible impact'].filter(Boolean).join(' · ');

    const lat = Number(valueAt(data, ['lat', 'latitude', 'location.lat', 'gps.lat']));
    const lng = Number(valueAt(data, ['lng', 'lon', 'longitude', 'location.lng', 'gps.lng']));
    if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
      const marker = L.marker([lat, lng], { icon: incidentIcon }).addTo(map);
      marker.bindPopup(`<b>${escapeHtml(isSos ? 'SOS panic alert' : 'Possible accident')}</b><br>${lat.toFixed(6)}, ${lng.toFixed(6)}<br>${happenedAt.toLocaleString()}`);
      incidentMarkers.push(marker);
    }
    $('mapState').textContent = isSos ? 'SOS alert received' : 'Accident event received';
  }

  function renderEvents() {
    $('eventCountBadge').textContent = String(eventItems.length);
    $('eventList').innerHTML = eventItems.length ? eventItems.map((event) => {
      const lat = valueAt(event.data, ['lat', 'latitude', 'location.lat', 'gps.lat']);
      const lng = valueAt(event.data, ['lng', 'lon', 'longitude', 'location.lng', 'gps.lng']);
      const coords = Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))
        ? `${Number(lat).toFixed(6)}, ${Number(lng).toFixed(6)}`
        : 'No GPS fix included';
      return `<article class="event-item"><b>${escapeHtml(event.message)}</b><p>${escapeHtml(coords)}</p><div class="event-meta"><span>${event.date.toLocaleString()}</span><button data-event-id="${escapeHtml(event.id)}">Show on map</button></div></article>`;
    }).join('') : '<div class="empty-state"><div class="empty-icon">✓</div><b>All quiet</b><p>When an accident alert arrives, it’ll show up here with the latest available location.</p></div>';
  }

  function handleMessage(topic, payload) {
    let data;
    try {
      data = JSON.parse(payload.toString());
    } catch (error) {
      console.warn('[MQTT] Ignored non-JSON message on', topic);
      return;
    }
    if (typeof data !== 'object' || data === null) return;
    $('lastUpdate').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    $('deviceName').textContent = valueAt(data, ['deviceName', 'deviceId']) || 'Bag tracker';
    $('detailDeviceId').textContent = valueAt(data, ['deviceId']) || deviceId || 'Configured device';
    hasTrackerMessage = true;
    setConnectionState('online');
    updateLocation(data);
    if (isAlert(data, topic)) addAlert(data);
  }

  function connect(config) {
    if (typeof mqtt === 'undefined') {
      $('formError').textContent = 'MQTT client could not load. Check your internet connection and refresh this page.';
      return;
    }
    if (client) {
      client.end(true);
      client = null;
    }
    deviceId = config.deviceId;
    hasTrackerMessage = false;
    $('detailDeviceId').textContent = deviceId;
    $('deviceName').textContent = deviceId;
    $('formError').textContent = '';
    modal.hidden = true;
    setConnectionState('connecting', 'Opening secure MQTT connection');

    const options = {
      clientId: `trailguard_${Math.random().toString(16).slice(2, 10)}`,
      clean: true,
      connectTimeout: 10000,
      reconnectPeriod: 3000,
      keepalive: 30
    };
    if (config.username) options.username = config.username;
    if (config.password) options.password = config.password;

    try {
      client = mqtt.connect(config.url, options);
    } catch (error) {
      setConnectionState('offline', error.message || 'Could not start MQTT connection');
      return;
    }
    client.on('connect', () => {
      setConnectionState('online', 'Connected to MQTT broker; waiting for tracker data');
      client.subscribe([config.statusTopic, config.eventTopic], { qos: 0 }, (error) => {
        if (error) setConnectionState('offline', `Subscription failed: ${error.message}`);
        else console.info('[MQTT] Subscribed to tracker topics');
      });
    });
    client.on('message', handleMessage);
    client.on('reconnect', () => setConnectionState('connecting', 'Reconnecting to MQTT broker'));
    client.on('offline', () => setConnectionState('offline', 'MQTT client is offline'));
    client.on('close', () => {
      if (client) setConnectionState('offline', 'MQTT connection closed');
    });
    client.on('error', (error) => {
      console.error('[MQTT]', error);
      setConnectionState('offline', error.message || 'MQTT connection error');
    });
  }

  function openModal() {
    $('formError').textContent = '';
    modal.hidden = false;
    $('brokerUrl').focus();
  }
  function closeModal() { modal.hidden = true; }
  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  }

  ['openConnection', 'connectButton', 'bannerConnect', 'helpConnect'].forEach((id) => $(id).addEventListener('click', openModal));
  ['closeModal', 'cancelConnect'].forEach((id) => $(id).addEventListener('click', closeModal));
  modal.addEventListener('click', (event) => { if (event.target === modal) closeModal(); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeModal(); });

  $('connectionForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const config = {
      url: $('brokerUrl').value.trim(),
      username: $('brokerUser').value.trim(),
      password: $('brokerPassword').value,
      deviceId: $('deviceIdInput').value.trim(),
      statusTopic: $('statusTopic').value.trim(),
      eventTopic: $('eventTopic').value.trim()
    };
    if (!/^wss?:\/\//i.test(config.url)) {
      $('formError').textContent = 'Enter a broker URL beginning with ws:// or wss://.';
      return;
    }
    if (!config.statusTopic || !config.eventTopic || !config.deviceId) {
      $('formError').textContent = 'Enter the device ID and both MQTT topics.';
      return;
    }
    connect(config);
  });

  $('copyCoordinates').addEventListener('click', async () => {
    if (!currentLatLng) return;
    const coords = `${currentLatLng[0].toFixed(6)}, ${currentLatLng[1].toFixed(6)}`;
    try {
      await navigator.clipboard.writeText(coords);
      $('copyCoordinates').textContent = 'Copied';
      setTimeout(() => { $('copyCoordinates').textContent = 'Copy'; }, 1200);
    } catch (_) {
      $('copyCoordinates').textContent = coords;
    }
  });
  $('recenterButton').addEventListener('click', () => {
    if (currentLatLng) map.setView(currentLatLng, Math.max(map.getZoom(), 16));
  });
  $('clearEvents').addEventListener('click', () => {
    eventItems.length = 0;
    incidentMarkers.forEach((marker) => map.removeLayer(marker));
    incidentMarkers = [];
    $('alertCount').textContent = '0';
    $('latestEventTime').textContent = '—';
    $('detailMotion').textContent = 'No recent event';
    renderEvents();
  });
  $('eventList').addEventListener('click', (event) => {
    const button = event.target.closest('[data-event-id]');
    if (!button) return;
    const item = eventItems.find((entry) => entry.id === button.dataset.eventId);
    if (!item) return;
    const lat = Number(valueAt(item.data, ['lat', 'latitude', 'location.lat', 'gps.lat']));
    const lng = Number(valueAt(item.data, ['lng', 'lon', 'longitude', 'location.lng', 'gps.lng']));
    if (Number.isFinite(lat) && Number.isFinite(lng)) map.setView([lat, lng], 17);
    else if (currentLatLng) map.setView(currentLatLng, 16);
  });

  setInterval(() => {
    if (!lastFixTime) return;
    const ageSeconds = Math.floor((Date.now() - lastFixTime) / 1000);
    $('coordAge').textContent = ageSeconds < 5 ? 'Updated just now' : `Last fix ${ageSeconds}s ago`;
    if (ageSeconds > 60 && $('gpsFix').textContent === 'Valid') {
      $('gpsFix').textContent = 'Stale';
      $('gpsNote').textContent = 'No fresh GPS fix in the last minute';
    }
  }, 1000);

  renderEvents();
})();
