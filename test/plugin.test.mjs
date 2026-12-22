import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../src/index.js', import.meta.url), 'utf8'), context);
const plugin = context.meloxPlugin;
const origin = 'http://192.168.1.42:8096';
const song = { Id: 'track1', Name: 'Test song', RunTimeTicks: 12000000 };

function fixture(handler, signedIn = true) {
  const profile = JSON.stringify({ origin, userId: 'user1', name: 'Listener' });
  const storage = new Map([['username', 'Listener'], ...(signedIn ? [['profile', profile]] : [])]);
  let token = signedIn ? 'fixture' : null;
  return {
    lan: {
      origin: async () => `${origin}/`,
      signedIn: async () => token !== null,
      signIn: async value => { token = value; },
      signOut: async () => { token = null; },
    },
    storage: {
      get: async key => storage.get(key) ?? null,
      set: async (key, value) => { storage.set(key, value); },
      remove: async key => { storage.delete(key); },
    },
    http: {
      async request(request) {
        const url = new URL(request.url);
        assert.equal(url.origin, origin);
        return handler(request, url);
      },
    },
  };
}
const json = body => ({ status: 200, body: JSON.stringify(body) });

test('every manifest capability has the required entry points', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const required = {
    ui: ['uiPage', 'uiAction'], search: ['search'], playback: ['resolvePlayback'],
    lyrics: ['lyrics'], download: ['resolveDownload'],
    albums: ['searchAlbums', 'albumDetail'], artists: ['searchArtists', 'artistDetail'],
    playlists: ['playlists', 'searchPlaylists', 'playlistDetail'],
    userLibrary: ['accountSummary', 'userPlaylists', 'savedAlbums', 'followedArtists'],
    favorites: ['isFavorite', 'setFavorite'], favoriteTracksRead: ['favoriteTracksPage'], playlistWrite: ['writablePlaylists', 'addTrackToPlaylist'],
    playlistCreate: ['createPlaylist'], playlistRename: ['renamePlaylist'], playlistDelete: ['deletePlaylist'],
    playlistRemoveMember: ['removePlaylistMember'], playlistReorder: ['movePlaylistMember'],
  };
  for (const capability of manifest.capabilities) {
    for (const method of required[capability]) assert.equal(typeof plugin[method], 'function', method);
  }
});

test('login stores the token through the LAN vault and logs out', async () => {
  const host = fixture((request, url) => {
    assert.equal(url.pathname, '/Users/AuthenticateByName');
    assert.equal(request.method, 'POST');
    assert.equal(request.credential, undefined);
    assert.equal(JSON.parse(request.body).Pw, 'fixture-password');
    return json({ AccessToken: 'issued-token', User: { Id: 'user1', Name: 'Listener' } });
  }, false);
  await plugin.uiAction({ control: 'password', value: 'fixture-password' }, host);
  assert.equal((await plugin.accountSummary(host)).id, 'user1');
  assert.doesNotMatch(await host.storage.get('profile'), /issued-token|fixture-password/);
  await plugin.uiAction({ control: 'logout' }, host);
  assert.equal(await plugin.accountSummary(host), null);
});

test('search preserves resource IDs, duration, and pagination', async () => {
  const host = fixture((request, url) => {
    assert.equal(request.credential, 'active');
    assert.equal(url.searchParams.get('StartIndex'), '10');
    assert.equal(url.searchParams.get('SearchTerm'), 'test & music');
    return json({ Items: [song], TotalRecordCount: 23 });
  });
  const page = await plugin.search('test & music', 2, 10, host);
  assert.equal(page.items[0].id, 'track1');
  assert.equal(page.items[0].durationMs, 1200);
  assert.equal(page.hasMore, true);
  const audio = await plugin.resolvePlayback(page.items[0], 'high', host);
  assert.equal(audio.credential, 'active');
  assert.equal(new URL(audio.url).searchParams.get('MaxStreamingBitrate'), '320000');
});

test('playlist removal uses its member ID even for duplicate tracks', async () => {
  const host = fixture((request, url) => {
    if (url.pathname.endsWith('/playlist1')) return json({ Id: 'playlist1', Name: 'Playlist' });
    if (request.method === 'DELETE') {
      assert.equal(request.credential, 'active');
      assert.equal(url.searchParams.get('EntryIds'), 'entry2');
      return { status: 204, body: '' };
    }
    return json({ Items: [{ ...song, PlaylistItemId: 'entry1' }, { ...song, PlaylistItemId: 'entry2' }], TotalRecordCount: 2 });
  });
  const detail = await plugin.playlistDetail('playlist1', 1, 10, host);
  assert.deepEqual(Array.from(detail.memberIds), ['entry1', 'entry2']);
  await plugin.removePlaylistMember('playlist1', detail.memberIds[1], host);
});


test('playlist ordering uses the entry index after removal', async () => {
  const paths = [];
  const host = fixture((request, url) => {
    if (request.method === 'POST') {
      paths.push(url.pathname);
      return { status: 204, body: '' };
    }
    const start = Number(url.searchParams.get('StartIndex'));
    const limit = Number(url.searchParams.get('Limit'));
    return json({ Items: ['a', 'b', 'c'].slice(start, start + limit).map(PlaylistItemId => ({ ...song, PlaylistItemId })), TotalRecordCount: 3 });
  });
  await plugin.movePlaylistMember('playlist1', 'a', 'c', false, host);
  await plugin.movePlaylistMember('playlist1', 'c', 'a', true, host);
  await plugin.movePlaylistMember('playlist1', 'a', 'b', true, host);
  assert.deepEqual(paths, ['/Playlists/playlist1/Items/a/Move/2', '/Playlists/playlist1/Items/c/Move/0']);
});

test('reverse proxy path applies to sign-in, catalog, images and playback on the authorized origin', async () => {
  const paths = [];
  const host = fixture((request, url) => {
    paths.push(url.pathname);
    if (url.pathname.endsWith('/AuthenticateByName')) {
      assert.equal(request.credential, undefined);
      return json({ AccessToken: 'issued-token', User: { Id: 'user1', Name: 'Listener' } });
    }
    assert.equal(request.credential, 'active');
    return json({ Items: [song], TotalRecordCount: 1 });
  }, false);
  await plugin.uiAction({ control: 'server-path', value: '/media/jellyfin/' }, host);
  await plugin.uiAction({ control: 'password', value: 'fixture-password' }, host);
  await plugin.uiAction({ control: 'server-path', value: '/different' }, host);
  const item = (await plugin.search('test', 1, 10, host)).items[0];
  assert.deepEqual(paths, ['/media/jellyfin/Users/AuthenticateByName', '/media/jellyfin/Users/user1/Items']);
  assert.equal(item.artworkUrl, `${origin}/media/jellyfin/Items/track1/Images/Primary`);
  assert.equal(new URL((await plugin.resolvePlayback(item, 'high', host)).url).pathname, '/media/jellyfin/Audio/track1/universal');
  await plugin.uiAction({ control: 'logout' }, host);
  await plugin.uiAction({ control: 'server-path', value: '' }, host);
  assert.equal(await host.storage.get('serverPath'), '');
});

test('reverse proxy path rejects origins, traversal, escapes and query delimiters', async () => {
  const host = fixture(() => assert.fail('unexpected network request'), false);
  for (const value of ['https://example.com/jf', '//example.com', '/foo/..', '/%2e%2e', '/foo?x=1', '/foo#bar', '/foo\\bar']) {
    await assert.rejects(plugin.uiAction({ control: 'server-path', value }, host), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(await host.storage.get('serverPath'), null);
});

test('catalog preserves album links, counts and advertised track quality', async () => {
  const host = fixture((_request, url) => {
    if (url.searchParams.get('IncludeItemTypes') === 'MusicAlbum') {
      assert.equal(url.searchParams.get('Fields'), 'ChildCount');
      return json({ Items: [{ Id: 'album1', Name: 'Album', AlbumArtist: 'Artist', ChildCount: 3,
        PremiereDate: '2024-03-04T00:00:00Z' }], TotalRecordCount: 1 });
    }
    return json({ Items: [{ ...song, Bitrate: 320000, Album: 'Album', AlbumId: 'album1',
      ArtistItems: [{ Id: 'artist1', Name: 'Artist' }] }, { Id: 'track2' }], TotalRecordCount: 2 });
  });
  const [item, unknown] = (await plugin.search('test', 1, 10, host)).items;
  assert.equal(item.album.id, 'album1');
  assert.equal(item.artists[0].id, 'artist1');
  assert.equal(item.bestBitrate, 320000);
  assert.equal(item.bestQuality, 'high');
  assert.equal(unknown.bestQuality, undefined);
  assert.equal((await plugin.resolvePlayback(item, 'lossless', host)).actualQuality, 'high');
  assert.equal((await plugin.resolvePlayback(item, 'standard', host)).actualQuality, 'standard');
  const album = (await plugin.searchAlbums('album', 1, 10, host)).items[0];
  assert.equal(album.trackCount, 3);
  assert.equal(album.artists[0].name, 'Artist');
  assert.equal(album.releaseDate, '2024-03-04T00:00:00Z');
});


test('favorite state is account-scoped and missing state is rejected', async () => {
  let userData = { IsFavorite: true };
  const host = fixture((request, url) => {
    assert.equal(request.credential, 'active');
    assert.equal(url.pathname, '/Users/user1/Items/track1');
    return json({ UserData: userData });
  });
  assert.equal(await plugin.isFavorite({ id: 'track1' }, host), true);
  userData = { IsFavorite: false };
  assert.equal(await plugin.isFavorite({ id: 'track1' }, host), false);
  userData = {};
  await assert.rejects(plugin.isFavorite({ id: 'track1' }, host), { code: 'INVALID_ARGUMENT' });
});

test('supports playlist deletion, downloads and native Jellyfin lyrics', async () => {
  const deletes = [];
  const host = fixture((request, url) => {
    if (url.pathname === '/Users/user1/Items/pl1') return json({ Id: 'pl1', Type: 'Playlist', CanDelete: true });
    if (request.method === 'DELETE' && url.pathname === '/Items/pl1') {
      assert.equal(request.credential, 'active');
      deletes.push(url.pathname);
      return { status: 204, body: '' };
    }
    if (url.pathname === '/Audio/track1/Lyrics') {
      return json({ Lyrics: [{ Start: 15000000, Text: 'First line' }, { Start: 30000000, Text: 'Second line' }] });
    }
    return { status: 404, body: '' };
  });
  await plugin.deletePlaylist('pl1', host);
  assert.deepEqual(deletes, ['/Items/pl1']);
  const dl = await plugin.resolveDownload({ id: 'track1', bestQuality: 'lossless' }, 'lossless', host);
  assert.equal(dl.credential, 'active');
  assert.equal(dl.actualQuality, 'lossless');
  const lrc = await plugin.lyrics({ id: 'track1' }, host);
  assert.deepEqual(JSON.parse(JSON.stringify(lrc.lines)), [
    { timeMs: 1500, text: 'First line' },
    { timeMs: 3000, text: 'Second line' },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(await plugin.lyrics({ id: 'missing' }, host))), { lines: [] });
});


test('playlist deletion rejects other library items and uneditable playlists', async () => {
  for (const item of [{Id: 'pl1', Type: 'Audio'}, {Id: 'other', Type: 'Playlist'},
    {Id: 'pl1', Type: 'Playlist'}, {Id: 'pl1', Type: 'Playlist', CanDelete: false}, {Id: 'pl1', Type: 'Playlist', CanDelete: true, CanEdit: false}]) {
    const calls = [];
    const host = fixture((request, url) => {
      calls.push(`${request.method} ${url.pathname}`);
      return json(item);
    });
    await assert.rejects(plugin.deletePlaylist('pl1', host), {code: 'PERMISSION_DENIED'});
    assert.deepEqual(calls, ['GET /Users/user1/Items/pl1']);
  }
});

test('long Jellyfin playlists keep server offsets and dispatch one member move', async () => {
  const ids = Array.from({ length: 410 }, (_, i) => ({ PlaylistItemId: `entry${i}` }));
  const writes = [];
  const host = fixture((request, url) => {
    if (request.method === 'POST') { writes.push(url.pathname); return { status: 204, body: '' }; }
    const start = Number(url.searchParams.get('StartIndex'));
    const limit = Number(url.searchParams.get('Limit'));
    return json({ Items: ids.slice(start, start + limit), TotalRecordCount: ids.length });
  });
  await plugin.movePlaylistMember('playlist1', 'entry2', 'entry309', false, host);
  assert.deepEqual(writes, ['/Playlists/playlist1/Items/entry2/Move/309']);
});

test('same-length reorder detected after lookup sends no mutation', async () => {
  let writes = 0;
  const host = fixture((request, url) => {
    if (request.method === 'POST') { writes++; return { status: 204, body: '' }; }
    if (url.searchParams.get('Limit') === '1') return json({ Items: [{ PlaylistItemId: 'another' }], TotalRecordCount: 3 });
    return json({ Items: ['a','b','c'].map(PlaylistItemId => ({ PlaylistItemId })), TotalRecordCount: 3 });
  });
  await assert.rejects(plugin.movePlaylistMember('playlist1','a','c',false,host), {code:'CONFLICT'});
  assert.equal(writes, 0);
});



test('candidate only reads current audio favorites with stable offsets and no returned URLs', async () => {
  const calls = [];
  const host = fixture((request, url) => {
    assert.equal(request.method, 'GET');
    assert.equal(request.credential, 'active');
    assert.equal(url.pathname, '/proxy/Users/user1/Items');
    const query = Object.fromEntries(url.searchParams);
    const offset = Number(query.StartIndex);
    calls.push(offset);
    assert.deepEqual(query, { IncludeItemTypes: 'Audio', Recursive: 'true', IsFavorite: 'true', EnableUserData: 'true',
      EnableTotalRecordCount: 'true', SortBy: 'SortName', StartIndex: String(offset), Limit: '100' });
    return json({ Items: Array.from({length: Math.min(100, 102 - offset)}, (_, i) => ({
      Id: `item-${offset + i}`, Name: 'Fixture', Type: 'Audio', UserData: {IsFavorite: true},
      cover: 'https://fixture.invalid/image', Token: 'test-token'
    })), TotalRecordCount: 102 });
  });
  await host.storage.set('serverPath', '/proxy');
  await host.storage.set('profile', JSON.stringify({origin: origin + '/proxy', userId: 'user1'}));
  const first = await plugin.favoriteTracksPage(1, 100, host);
  const second = await plugin.favoriteTracksPage(2, 100, host);
  assert.deepEqual(calls, [0, 100]);
  assert.equal(first.items.length, 100);
  assert.equal(second.items.map(row => row.id).join(','), 'item-100,item-101');
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  assert.equal(second.pageSize, 100);
  assert.equal(second.total, 102);
  assert.doesNotMatch(JSON.stringify([first, second]), /test-token|https?:|UserData|artworkUrl/);
});

test('favorite page fails closed on bad rows, duplicate IDs, or incomplete declared windows', async () => {
  const favorite = {...song, UserData: {IsFavorite: true}};
  for (const invalid of [
    { Items: [song], TotalRecordCount: 1 },
    { Items: [{...favorite, Type: 'MusicAlbum'}], TotalRecordCount: 1 },
    { Items: [favorite, favorite], TotalRecordCount: 2 },
    { Items: [favorite], TotalRecordCount: 2 },
    { TotalRecordCount: 0 },
    { Items: [], TotalRecordCount: null },
  ]) {
    await assert.rejects(plugin.favoriteTracksPage(1, 100, fixture(() => json(invalid))), {code:'INVALID_ARGUMENT'});
  }
  let calls = 0;
  const host = fixture(() => { calls++; return json({Items:[],TotalRecordCount:0}); });
  for (const [page, size] of [[0,1], [101,1], [1,101], [1.2,10], [1,'10']]) {
    await assert.rejects(plugin.favoriteTracksPage(page, size, host), {code:'INVALID_ARGUMENT'});
  }
  assert.equal(calls, 0);
  const empty = await plugin.favoriteTracksPage(1, 100, host);
  assert.equal(empty.items.length, 0);
  assert.equal(empty.total, 0);
  assert.equal(empty.hasMore, false);
});

test('changed account or canceled transport cannot publish a favorite page', async () => {
  const host = fixture(async () => {
    await host.storage.set('profile', JSON.stringify({origin,userId:'other'}));
    return json({Items:[],TotalRecordCount:0});
  });
  await assert.rejects(plugin.favoriteTracksPage(1, 100, host), {code:'CANCELLED'});
  const cancelled = {code:'CANCELLED'};
  await assert.rejects(plugin.favoriteTracksPage(1, 100, fixture(() => { throw cancelled; })), error => error === cancelled);
  await assert.rejects(plugin.favoriteTracksPage(1, 100, fixture(() => ({status:429,body:''}))), {code:'RATE_LIMITED'});
});
