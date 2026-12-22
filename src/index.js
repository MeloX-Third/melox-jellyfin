/* SPDX-License-Identifier: GPL-3.0-only */
(() => {
  const authHeader = 'MediaBrowser Client="MeloX", Device="Android", DeviceId="melox-jellyfin-plugin", Version="0.2.0"';
  const fail = code => { throw { code }; };
  const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  function id(value) {
    if (!validId(value)) fail('INVALID_ARGUMENT');
    return value;
  }
  function serverPath(value) {
    if (typeof value !== 'string' || value.length > 512) fail('INVALID_ARGUMENT');
    const trimmed = value.trim();
    if (trimmed === '' || trimmed === '/') return '';
    const path = trimmed.replace(/\/$/, '');
    if (!/^\/(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)(?:\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)*$/.test(path)) {
      fail('INVALID_ARGUMENT');
    }
    return path;
  }
  async function origin(host) {
    const address = await host.lan?.origin();
    if (!address) fail('PERMISSION_DENIED');
    return address.replace(/\/$/, '') + serverPath(await host.storage.get('serverPath') ?? '');
  }
  async function session(host) {
    const root = await origin(host);
    const stored = await host.storage.get('profile');
    const profile = stored ? JSON.parse(stored) : null;
    if (profile?.origin !== root || !validId(profile.userId) || !await host.lan.signedIn()) fail('LOGIN_REQUIRED');
    return profile;
  }
  function url(root, path, query = {}) {
    const entries = Object.entries(query).filter(([, value]) => value !== undefined);
    return root + path + (entries.length ? '?' + entries.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&') : '');
  }
  async function request(host, root, path, { query, method = 'GET', body, authenticated = true } = {}) {
    const response = await host.http.request({
      url: url(root, path, query), method,
      headers: { Accept: 'application/json', 'X-Emby-Authorization': authHeader },
      ...(authenticated ? { credential: 'active' } : {}),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 401 || response.status === 403) fail(authenticated ? 'AUTH_EXPIRED' : 'LOGIN_REQUIRED');
    if (response.status === 404) fail('NOT_FOUND');
    if (response.status === 429) fail('RATE_LIMITED');
    if (response.status < 200 || response.status >= 300) fail('NETWORK_REQUEST_FAILED');
    return response.body.trim() ? JSON.parse(response.body) : {};
  }
  const name = (value, fallback, limit = 1024) => typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : fallback;
  const image = (root, itemId) => `${root}/Items/${itemId}/Images/Primary`;
  const qualityRanks = { standard: 1, high: 2, lossless: 3, hiResolution: 4, immersive: 4, master: 5 };
  const count = (value, maximum = Number.MAX_SAFE_INTEGER) =>
    Number.isSafeInteger(value) && value >= 0 && value <= maximum ? value : undefined;
  function artistRefs(item) {
    const artists = Array.isArray(item.ArtistItems) ? item.ArtistItems.flatMap(artist => {
      const artistName = name(artist?.Name, '', 512);
      return artistName ? [{ name: artistName, ...(validId(artist.Id) ? { id: artist.Id } : {}) }] : [];
    }).slice(0, 32) : [];
    return artists.length ? artists : [{ name: name(item.AlbumArtist, '未知歌手', 512) }];
  }
  function track(root, item) {
    const itemId = id(item.Id);
    const duration = Math.floor(item.RunTimeTicks / 10000);
    const albumName = name(item.Album, '');
    const bestBitrate = count(item.Bitrate, 2147483647);
    const bestQuality = bestBitrate >= 900000 ? 'lossless' : bestBitrate >= 256000 ? 'high' : 'standard';
    return {
      id: itemId, title: name(item.Name, itemId), artworkUrl: image(root, itemId), availability: 'playable',
      artists: artistRefs(item),
      ...(albumName ? { album: { name: albumName, ...(validId(item.AlbumId) ? { id: item.AlbumId } : {}) } } : {}),
      ...(duration >= 0 && duration <= 86400000 ? { durationMs: duration } : {}),
      ...(bestBitrate ? { bestBitrate, bestQuality } : {}),
    };
  }
  function summary(root, item, type) {
    const itemId = id(item.Id);
    const label = name(item.Name, itemId, type === 'MusicArtist' ? 512 : 1024);
    const artworkUrl = image(root, itemId);
    if (type === 'MusicArtist') return { id: itemId, name: label, artworkUrl };
    const trackCount = count(item.ChildCount, 2147483647);
    const result = { id: itemId, title: label, artworkUrl, ...(trackCount !== undefined ? { trackCount } : {}) };
    if (type === 'Playlist') return { ...result, isEditable: item.CanEdit !== false };
    const releaseDate = name(item.PremiereDate, '', 80);
    return { ...result, artists: artistRefs(item), ...(releaseDate ? { releaseDate } : {}) };
  }
  function list(data, page, pageSize, map) {
    const raw = Array.isArray(data.Items) ? data.Items : [];
    const total = Number.isSafeInteger(data.TotalRecordCount) && data.TotalRecordCount >= 0 ? data.TotalRecordCount : undefined;
    return {
      items: raw.slice(0, pageSize).map(map), page, pageSize,
      ...(total === undefined ? {} : { total }),
      hasMore: total === undefined ? raw.length >= pageSize : page * pageSize < total,
    };
  }
  const pagination = (page, pageSize) => ({ StartIndex: (page - 1) * pageSize, Limit: pageSize });
  async function search(host, type, query, page, pageSize, filters = {}, profile) {
    const { origin: root, userId } = profile ?? await session(host);
    const data = await request(host, root, `/Users/${userId}/Items`, {
      query: { IncludeItemTypes: type, Recursive: true, SearchTerm: query || undefined,
        Fields: type === 'MusicArtist' ? undefined : 'ChildCount', ...pagination(page, pageSize), ...filters },
    });
    return list(data, page, pageSize, item => type === 'Audio' ? track(root, item) : summary(root, item, type));
  }
  async function collection(host, type, resource, page, pageSize) {
    const profile = await session(host);
    const { userId, origin: root } = profile;
    const item = await request(host, root, `/Users/${userId}/Items/${id(resource)}`);
    const info = summary(root, item, type);
    if (type === 'Playlist') {
      const data = await request(host, root, `/Playlists/${resource}/Items`, { query: { UserId: userId, ...pagination(page, pageSize) } });
      const tracks = list(data, page, pageSize, item => track(root, item));
      const memberIds = data.Items?.slice(0, tracks.items.length).map(item => item.PlaylistItemId);
      const editable = Array.isArray(memberIds) && memberIds.length > 0 && memberIds.every(validId) && new Set(memberIds).size === memberIds.length;
      return { summary: info, tracks, ...(editable ? { memberIds } : {}) };
    }
    const filters = type === 'MusicAlbum' ? { ParentId: resource } : { ArtistIds: resource };
    return { summary: info, tracks: await search(host, 'Audio', '', page, pageSize, filters, profile) };
  }
  function favorites(host, type, page, size) {
    return search(host, type, '', page, size, { Filters: 'IsFavorite' });
  }
  async function playlistCommand(host, path, options) {
    const { origin: root, userId } = await session(host);
    return request(host, root, path, { ...options, query: { UserId: userId, ...options.query } });
  }
  const playlistList = (page, size, host) => search(host, 'Playlist', '', page, size);

  globalThis.meloxPlugin = {
    search: (query, page, size, host) => search(host, 'Audio', query, page, size, { SortBy: 'SortName' }),
    searchAlbums: (query, page, size, host) => search(host, 'MusicAlbum', query, page, size),
    searchArtists: (query, page, size, host) => search(host, 'MusicArtist', query, page, size),
    searchPlaylists: (query, page, size, host) => search(host, 'Playlist', query, page, size),
    playlists: playlistList,
    userPlaylists: playlistList,
    async writablePlaylists(page, size, host) {
      const result = await playlistList(page, size, host);
      return { ...result, items: result.items.filter(item => item.isEditable) };
    },
    savedAlbums: (page, size, host) => favorites(host, 'MusicAlbum', page, size),
    followedArtists: (page, size, host) => favorites(host, 'MusicArtist', page, size),
    playlistDetail: (resource, page, size, host) => collection(host, 'Playlist', resource, page, size),
    albumDetail: (resource, page, size, host) => collection(host, 'MusicAlbum', resource, page, size),
    artistDetail: (resource, page, size, host) => collection(host, 'MusicArtist', resource, page, size),
    async accountSummary(host) {
      if (!await host.lan?.signedIn()) return null;
      const profile = await session(host);
      return { id: profile.userId, displayName: profile.name, subtitle: profile.origin };
    },
    async resolvePlayback(item, quality, host) {
      if (!await host.lan?.signedIn()) return { type: 'loginRequired' };
      const { origin: root, userId } = await session(host);
      const bitrate = quality === 'standard' ? 128000 : quality === 'high' ? 320000 : undefined;
      const actualQuality = qualityRanks[item.bestQuality] && qualityRanks[quality]
        ? (qualityRanks[item.bestQuality] < qualityRanks[quality] ? item.bestQuality : quality) : undefined;
      return { type: 'playable', url: url(root, `/Audio/${id(item.id)}/universal`, { UserId: userId, MaxStreamingBitrate: bitrate }),
        credential: 'active', ...(actualQuality ? { actualQuality } : {}) };
    },
    resolveDownload(item, quality, host) {
      return this.resolvePlayback(item, quality, host);
    },
    async lyrics(item, host) {
      if (!await host.lan?.signedIn()) return { lines: [] };
      const { origin: root } = await session(host);
      try {
        const data = await request(host, root, `/Audio/${id(item.id)}/Lyrics`);
        const entries = Array.isArray(data?.Lyrics) ? data.Lyrics : [];
        if (!entries.length) return { lines: [] };
        const hasTiming = entries.some(row => Number.isFinite(row?.Start) && row.Start >= 0);
        if (!hasTiming) {
          return {
            isUnsynchronized: true,
            lines: entries
              .map(row => name(row?.Text, '', 4096))
              .filter(Boolean)
              .slice(0, 2000)
              .map(text => ({ timeMs: 0, text })),
          };
        }
        const lines = [];
        for (const row of entries) {
          const text = typeof row?.Text === 'string' ? row.Text.trim().slice(0, 4096) : '';
          if (!text) continue;
          const timeMs = Math.max(0, Math.round((Number(row?.Start) || 0) / 10000));
          if (timeMs <= 86400000) lines.push({ timeMs, text });
        }
        return { lines: lines.sort((a, b) => a.timeMs - b.timeMs).slice(0, 2000) };
      } catch (error) {
        if (error?.code === 'NOT_FOUND') return { lines: [] };
        throw error;
      }
    },
    async favoriteTracksPage(page, size, host) {
      if (!Number.isInteger(page) || page < 1 || page > 100 ||
          !Number.isInteger(size) || size < 1 || size > 100) fail('INVALID_ARGUMENT');
      const { origin: root, userId } = await session(host);
      const data = await request(host, root, `/Users/${userId}/Items`, {
        query: { IncludeItemTypes: 'Audio', Recursive: true, IsFavorite: true, EnableUserData: true,
          EnableTotalRecordCount: true, SortBy: 'SortName', ...pagination(page, size) },
      });
      const current = await session(host);
      if (current.origin !== root || current.userId !== userId) fail('CANCELLED');
      const rows = data.Items;
      if (!Array.isArray(rows) || rows.length > size) fail('INVALID_ARGUMENT');
      const total = data.TotalRecordCount;
      if (total !== undefined && (!Number.isSafeInteger(total) || total < 0)) fail('INVALID_ARGUMENT');
      const offset = (page - 1) * size;
      if (total !== undefined && rows.length !== Math.min(size, Math.max(0, total - offset))) fail('INVALID_ARGUMENT');
      const seen = new Set();
      const items = rows.map(row => {
        if (row?.UserData?.IsFavorite !== true || (row.Type !== undefined && row.Type !== 'Audio') ||
            !validId(row.Id) || seen.has(row.Id)) fail('INVALID_ARGUMENT');
        seen.add(row.Id);
        const result = track(root, row);
        // This candidate's snapshot is intended for local persistence, not for loading private images.
        delete result.artworkUrl;
        return result;
      });
      return {
        items, page, pageSize: size,
        ...(total === undefined ? {} : { total }),
        hasMore: total === undefined ? items.length === size : offset + items.length < total,
      };
    },

    async isFavorite(item, host) {
      const { origin: root, userId } = await session(host);
      const data = await request(host, root, `/Users/${userId}/Items/${id(item.id)}`);
      const favorite = data.UserData?.IsFavorite;
      if (typeof favorite !== 'boolean') fail('INVALID_ARGUMENT');
      return favorite;
    },
    async setFavorite(item, favorite, host) {
      const { origin: root, userId } = await session(host);
      await request(host, root, `/Users/${userId}/FavoriteItems/${id(item.id)}`, { method: favorite ? 'POST' : 'DELETE', ...(favorite ? { body: {} } : {}) });
    },
    async addTrackToPlaylist(item, playlistId, host) {
      await playlistCommand(host, `/Playlists/${id(playlistId)}/Items`, { method: 'POST', body: {}, query: { Ids: id(item.id) } });
    },
    async createPlaylist(title, host) {
      const { origin: root, userId } = await session(host);
      const data = await request(host, root, '/Playlists', { method: 'POST', body: { Name: title, UserId: userId, MediaType: 'Audio' } });
      return summary(root, { Id: data.Id, Name: title }, 'Playlist');
    },
    async renamePlaylist(playlistId, title, host) {
      await playlistCommand(host, `/Playlists/${id(playlistId)}`, { method: 'POST', body: { Name: title } });
    },
    async deletePlaylist(playlistId, host) {
      const target = id(playlistId);
      const { origin: root, userId } = await session(host);
      const item = await request(host, root, `/Users/${userId}/Items/${target}`);
      if (item.Id !== target || item.Type !== 'Playlist' || item.CanDelete !== true || item.CanEdit === false) {
        fail('PERMISSION_DENIED');
      }
      await request(host, root, `/Items/${target}`, { method: 'DELETE', query: { UserId: userId } });
    },
    async removePlaylistMember(playlistId, memberId, host) {
      await playlistCommand(host, `/Playlists/${id(playlistId)}/Items`, { method: 'DELETE', query: { EntryIds: id(memberId) } });
    },
    async movePlaylistMember(playlistId, memberId, anchorId, before, host) {
      id(playlistId);
      id(memberId);
      id(anchorId);
      if (memberId === anchorId || typeof before !== 'boolean') fail('INVALID_ARGUMENT');
      const { origin: root, userId } = await session(host);
      const path = `/Playlists/${playlistId}/Items`;
      const size = 100;
      const query = { UserId: userId, EnableImages: false, EnableUserData: false, EnableTotalRecordCount: true };
      const read = (start, limit) => request(host, root, path, { query: { ...query, StartIndex: start, Limit: limit } });
      let from = -1;
      let anchor = -1;
      let total;
      const seen = new Set();
      // Leave IPC capacity for the account calls, verification reads and the one final write.
      for (let page = 0; page < 23; page++) {
        const start = page * size;
        const data = await read(start, size);
        const entries = data.Items;
        const nextTotal = count(data.TotalRecordCount);
        if (!Array.isArray(entries) || entries.length > size || (nextTotal !== undefined && total !== undefined && total !== nextTotal)) fail('CONFLICT');
        total = nextTotal ?? total;
        for (const [index, entry] of entries.entries()) {
          const member = entry?.PlaylistItemId;
          if (!validId(member) || seen.has(member)) fail('CONFLICT');
          seen.add(member);
          if (member === memberId) from = start + index;
          if (member === anchorId) anchor = start + index;
        }
        if (from >= 0 && anchor >= 0) {
          const destination = anchor + (before ? 0 : 1) - (from < anchor ? 1 : 0);
          if (destination === from) return;
          for (const [position, expected] of [[from, memberId], [anchor, anchorId]]) {
            const observed = await read(position, 1);
            if (observed.Items?.length !== 1 || observed.Items[0]?.PlaylistItemId !== expected ||
                (total !== undefined && count(observed.TotalRecordCount) !== total)) fail('CONFLICT');
          }
          await request(host, root, `${path}/${memberId}/Move/${destination}`, {
            method: 'POST', body: {}, query: { UserId: userId },
          });
          return;
        }
        if (entries.length < size || (total !== undefined && start + entries.length >= total)) fail('NOT_FOUND');
      }
      fail('UNSUPPORTED_OPERATION');
    },
    async uiPage(_request, host) {
      const address = await host.lan?.origin();
      const controls = [{ id: 'server', type: 'status', label: '服务器', value: address ?? '请先在插件详情授权服务器地址' }];
      if (address) {
        if (!await host.lan.signedIn()) {
          controls.push({ id: 'server-path', type: 'text', label: '反代路径（例如 /jellyfin）', value: await host.storage.get('serverPath') ?? '' });
        }
        controls.push({ id: 'user', type: 'text', label: '用户名', value: await host.storage.get('username') ?? '' });
        controls.push({ id: 'password', type: 'secret', label: '输入密码并登录' });
        if (await host.lan.signedIn()) controls.push({ id: 'logout', type: 'button', label: '退出登录' });
      }
      return { title: 'Jellyfin 账号', template: 'connection', controls };
    },
    async uiAction(action, host) {
      if (action.control === 'logout') {
        await host.lan.signOut();
        await host.storage.remove('profile');
        return { message: '已退出登录' };
      }
      if (action.control === 'server-path') {
        if (!await host.lan?.origin()) fail('PERMISSION_DENIED');
        if (await host.lan.signedIn()) return { message: '请先退出登录再修改反代路径' };
        await host.storage.set('serverPath', serverPath(action.value));
        return { message: '反代路径已保存' };
      }
      if (action.control === 'user' && typeof action.value === 'string') {
        await host.storage.set('username', action.value.trim());
        return { message: '用户名已保存' };
      }
      if (action.control !== 'password' || typeof action.value !== 'string') fail('INVALID_ARGUMENT');
      const username = await host.storage.get('username');
      if (!username) return { message: '请先保存用户名', refresh: false };
      const root = await origin(host);
      const data = await request(host, root, '/Users/AuthenticateByName', { method: 'POST', body: { Username: username, Pw: action.value }, authenticated: false });
      if (!data.AccessToken || !validId(data.User?.Id)) fail('LOGIN_REQUIRED');
      const previous = await host.storage.get('profile');
      await host.storage.set('profile', JSON.stringify({ origin: root, userId: data.User.Id, name: name(data.User.Name, username, 120) }));
      try {
        await host.lan.signIn(data.AccessToken);
      } catch (error) {
        if (previous === null) await host.storage.remove('profile');
        else await host.storage.set('profile', previous);
        throw error;
      }
      return { message: '登录成功' };
    },
  };
})();
