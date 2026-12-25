/**
 * @jest-environment jsdom
 *
 * service workerとして動くコードだが、chrome拡張のAPI以外はブラウザと同じ
 * 実行環境を前提にしているため、他のテストと同様にjsdomで検証する
 */
import { model } from './types/interface';

describe('background action.onClicked', (): void => {
  const tabsPageUrl = 'chrome-extension://abc/tabs.html';
  // アイコンをクリックしたウィンドウ。storageへの書き込みを待つ間に
  // ユーザーが別のウィンドウへ移っても、保存も終了もこのウィンドウを指す
  const CURRENT_WINDOW_ID = 1;
  let openedTabs: chrome.tabs.Tab[];
  let clickAction: (tab: chrome.tabs.Tab) => void;
  const create = jest.fn();
  const update = jest.fn();
  const move = jest.fn();
  const remove = jest.fn();
  let syncData: { [key: string]: string };
  let localData: { [key: string]: string };
  let syncSet: jest.Mock;
  // 読み込み直すたびに差し替わるため、読み込んだbackgroundと同じものを使う
  let chromeService: typeof import('./chromeService').chromeService;

  /**
   * 実物のstorage.syncと同じく、上限を超える分が1件でもあれば何も書かずに
   * 失敗する。大きさはキーの長さと、値をJSONにしたバイト数の合計で数える
   * @param {{[key: string]: string}} items 書き込む内容
   * @return {Promise<void>}
   */
  const setWithQuota = (items: { [key: string]: string }): Promise<void> => {
    const bytes = ([key, value]: [string, string]): number =>
      key.length + Buffer.byteLength(JSON.stringify(value));
    if (Object.entries(items).some((item) => bytes(item) > 8192)) {
      return Promise.reject(new Error('kQuotaBytesPerItem quota exceeded'));
    }
    const next = { ...syncData, ...items };
    const total = Object.entries(next).reduce((sum, i) => sum + bytes(i), 0);
    if (total > 102400) {
      return Promise.reject(new Error('kQuotaBytes quota exceeded'));
    }
    syncData = next;
    return Promise.resolve();
  };

  // 保存されているブロックを、indexの順に読み戻す
  const savedBlocks = async (): Promise<model.Block[]> =>
    ((await chromeService.storage.getAllBlock()) as model.Block[]).toSorted(
      (a, b) => a.indexNum - b.indexNum,
    );

  // 圧縮しても縮まない、毎回同じ内容の文字列。ブロックを上限まで膨らませる
  const noise = (seed: number, length: number): string => {
    let state = seed + 1;
    return Array.from({ length }, () => {
      state = (state * 48271) % 2147483647;
      return (state % 36).toString(36);
    }).join('');
  };

  const largeTabs = (count: number): chrome.tabs.Tab[] =>
    Array.from({ length: count }, (_, i) =>
      tab(i + 1, `https://example.com/${i}/${noise(i, 400)}`),
    );

  /**
   * 開かれているタブを1件作る
   * @param {number} id タブのid
   * @param {string} url タブのURL
   * @return {chrome.tabs.Tab} 作ったタブ
   */
  const tab = (
    id: number,
    url: string,
    windowId: number = CURRENT_WINDOW_ID,
  ): chrome.tabs.Tab =>
    ({ id: id, windowId: windowId, url: url, title: url }) as chrome.tabs.Tab;

  /**
   * chromeのAPIを差し替えたうえでbackgroundを読み込み、
   * アイコンのクリックを再現できる状態にする
   * @return {Promise<void>}
   */
  const loadBackground = async (): Promise<void> => {
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).chrome = {
      runtime: {
        getURL: (path: string): string => `chrome-extension://abc/${path}`,
        getManifest: () => ({ name: 'SyncTabClipper', version: '9.9.9' }),
        onInstalled: { addListener: (): void => undefined },
      },
      contextMenus: { onClicked: { addListener: (): void => undefined } },
      action: {
        onClicked: {
          addListener: (listener: (tab: chrome.tabs.Tab) => void): void => {
            clickAction = listener;
          },
        },
        setBadgeText: jest.fn(),
        setBadgeBackgroundColor: jest.fn(),
      },
      storage: {
        sync: {
          QUOTA_BYTES_PER_ITEM: 8192,
          get: () => Promise.resolve({ ...syncData }),
          set: syncSet,
        },
        local: {
          set: (items: { [key: string]: string }): Promise<void> => {
            Object.assign(localData, items);
            return Promise.resolve();
          },
        },
      },
      i18n: {
        getMessage: (key: string, args: string[] = []): string =>
          [key, ...args].join(' '),
      },
      tabs: {
        // 実物のqueryのurl条件はコミット済みのURLにしか当たらないため、
        // 読み込み中のタブはurlを指定した問い合わせでは返らない
        query: (queryInfo: chrome.tabs.QueryInfo): Promise<chrome.tabs.Tab[]> =>
          Promise.resolve(
            openedTabs.filter(
              (t) =>
                (queryInfo.url == null || t.url === queryInfo.url) &&
                (queryInfo.windowId == null ||
                  t.windowId === queryInfo.windowId),
            ),
          ),
        create: create,
        update: update,
        move: move,
        remove: remove,
      },
      windows: { update: jest.fn() },
    };
    ({ chromeService } = await import('./chromeService'));
    await import('./background');
  };

  beforeEach((): void => {
    openedTabs = [];
    create.mockClear();
    update.mockClear();
    move.mockClear();
    remove.mockClear();
    // indexが3から始まるよう、保存済みのブロックがある状態にする
    syncData = { t_len: '3' };
    localData = {};
    syncSet = jest.fn(setWithQuota);
  });

  /**
   * アイコンのクリックを再現し、非同期の処理が終わるまで待つ。
   * 複数のウィンドウを渡すと、前の保存を待たずに続けて押す
   * @param {number[]} windowIds アイコンを押すウィンドウのid
   * @return {Promise<void>}
   */
  const click = async (
    windowIds: number[] = [CURRENT_WINDOW_ID],
  ): Promise<void> => {
    for (const windowId of windowIds) {
      clickAction({ windowId } as chrome.tabs.Tab);
    }
    // onClickedのリスナーはPromiseを返さない。成功ならtabsページを前に出し、
    // 失敗ならエラーを記録するので、押した回数だけどちらかが起きるまで待つ
    const done = (): boolean =>
      create.mock.calls.length +
        update.mock.calls.length +
        (localData['error'] == null ? 0 : 1) >=
      windowIds.length;
    for (let i = 0; i < 1000 && !done(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(done()).toBe(true);
    // 続くタブの終了まで進める
    await new Promise((resolve) => setTimeout(resolve, 20));
  };

  test('現在のウィンドウの全タブを保存して閉じ、tabsページを開く', async (): Promise<void> => {
    openedTabs = [
      tab(1, 'https://example.com/a'),
      tab(2, 'https://example.com/b'),
    ];
    await loadBackground();

    await click();

    expect(await savedBlocks()).toEqual([
      expect.objectContaining({
        indexNum: 3,
        tabs: [
          expect.objectContaining({ url: 'https://example.com/a' }),
          expect.objectContaining({ url: 'https://example.com/b' }),
        ],
      }),
    ]);
    expect(syncData['t_len']).toBe('4');
    // 1つに収まったときは、分割のお知らせを出さない
    expect(localData['notice']).toBeUndefined();
    // クリックしたウィンドウのタブはこれから全部閉じる。tabsページを
    // 別のウィンドウに開くと、このウィンドウが空になって消える
    expect(create).toHaveBeenCalledWith({
      active: true,
      url: tabsPageUrl,
      windowId: CURRENT_WINDOW_ID,
    });
    expect(remove.mock.calls.map((call) => call[0])).toEqual([1, 2]);
  });

  // 既存のtabsページへ切り替えるようになったため、tabsページを閉じる対象に
  // 残すと切り替えた直後のタブを自分で閉じてしまう
  test('tabsページは保存も終了もせず、そのタブへ切り替える', async (): Promise<void> => {
    openedTabs = [tab(1, 'https://example.com/a'), tab(9, tabsPageUrl)];
    await loadBackground();

    await click();

    expect(await savedBlocks()).toEqual([
      expect.objectContaining({
        tabs: [expect.objectContaining({ url: 'https://example.com/a' })],
      }),
    ]);
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(9, { active: true });
    // tabsページ自身は閉じない
    expect(remove.mock.calls.map((call) => call[0])).toEqual([1]);
  });

  // 別ウィンドウのtabsページへフォーカスを移すだけで済ませると、
  // 現在のウィンドウは最後のタブまで閉じられてウィンドウごと消えてしまう
  test('別ウィンドウのtabsページは現在のウィンドウへ引き取ってから閉じる', async (): Promise<void> => {
    openedTabs = [
      tab(1, 'https://example.com/a'),
      tab(2, 'https://example.com/b'),
      tab(9, tabsPageUrl, 2),
    ];
    await loadBackground();

    await click();

    // 現在のウィンドウのタブだけを保存する
    expect(await savedBlocks()).toEqual([
      expect.objectContaining({
        tabs: [
          expect.objectContaining({ url: 'https://example.com/a' }),
          expect.objectContaining({ url: 'https://example.com/b' }),
        ],
      }),
    ]);
    // 2枚目を開かず、既存のtabsページを引き取る
    expect(create).not.toHaveBeenCalled();
    expect(move).toHaveBeenCalledWith(9, {
      windowId: CURRENT_WINDOW_ID,
      index: -1,
    });
    expect(update).toHaveBeenCalledWith(9, { active: true });
    // 引き取ったtabsページは閉じないので、ウィンドウが空にならない
    expect(remove.mock.calls.map((call) => call[0])).toEqual([1, 2]);
  });

  // 開いた直後のタブはurlが空でpendingUrlにだけ入る。判定を漏らすと、
  // 開きかけのtabsページを保存対象に含めて空のリンクを持つブロックを作り、
  // 既存として見つけられず2枚目も開いてしまう
  test('読み込み中のtabsページも保存も終了もしない', async (): Promise<void> => {
    const loading = {
      id: 9,
      windowId: CURRENT_WINDOW_ID,
      url: '',
      pendingUrl: tabsPageUrl,
    } as chrome.tabs.Tab;
    openedTabs = [tab(1, 'https://example.com/a'), loading];
    await loadBackground();

    await click();

    expect(await savedBlocks()).toEqual([
      expect.objectContaining({
        tabs: [expect.objectContaining({ url: 'https://example.com/a' })],
      }),
    ]);
    // 既存として見つけられずに2枚目を開くと、一覧が複数枚になる
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(9, { active: true });
    expect(remove.mock.calls.map((call) => call[0])).toEqual([1]);
  });

  // 保存するものがないのにindexを進めると、欠番だけが増えていく
  test('tabsページしか開いていないときは何も保存せず切り替えるだけ', async (): Promise<void> => {
    openedTabs = [tab(9, tabsPageUrl)];
    await loadBackground();

    await click();

    expect(syncSet).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(9, { active: true });
    expect(remove).not.toHaveBeenCalled();
  });

  describe('2つのウィンドウで同時に押したとき', (): void => {
    const OTHER_WINDOW_ID = 2;

    beforeEach((): void => {
      openedTabs = [
        tab(1, 'https://example.com/a'),
        tab(2, 'https://example.com/b', OTHER_WINDOW_ID),
      ];
    });

    // 並行して保存すると両方が同じindexを取り、後の書き込みが先のブロックを
    // 上書きする。元のタブは両方とも閉じるので、片方がどこにも残らない
    test('両方のタブを別々のブロックに保存する', async (): Promise<void> => {
      await loadBackground();
      // 読み込みに時間がかかる状態にして、並行していれば必ず重なるようにする
      jest
        .spyOn(chrome.storage.sync, 'get')
        .mockImplementation((): Promise<{ [key: string]: string }> => {
          const snapshot = { ...syncData };
          return new Promise((resolve) =>
            setTimeout(() => resolve(snapshot), 50),
          );
        });

      await click([CURRENT_WINDOW_ID, OTHER_WINDOW_ID]);

      expect(
        (await savedBlocks()).map((block) => [
          block.indexNum,
          block.tabs.map((t) => t.url),
        ]),
      ).toEqual([
        [3, ['https://example.com/a']],
        [4, ['https://example.com/b']],
      ]);
      expect(remove.mock.calls.map((call) => call[0])).toEqual([1, 2]);
    });

    test('先の保存が失敗しても、後の保存は進む', async (): Promise<void> => {
      const consoleErrorSpy = jest
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
      syncSet.mockRejectedValueOnce(new Error('write failed'));
      await loadBackground();

      try {
        await click([CURRENT_WINDOW_ID, OTHER_WINDOW_ID]);

        expect(localData['error']).toBe('write failed');
        expect(
          (await savedBlocks()).flatMap((block) =>
            block.tabs.map((t) => t.url),
          ),
        ).toEqual(['https://example.com/b']);
        // 保存できなかったウィンドウのタブは残す
        expect(remove.mock.calls.map((call) => call[0])).toEqual([2]);
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    // 閉じる前に確認を出すページでは、タブの終了がいつ済むか分からない
    test('先のウィンドウのタブが閉じ終わらなくても、後の保存は進む', async (): Promise<void> => {
      remove.mockReturnValueOnce(new Promise<void>(() => undefined));
      await loadBackground();

      await click([CURRENT_WINDOW_ID, OTHER_WINDOW_ID]);

      expect(await savedBlocks()).toHaveLength(2);
      expect(remove.mock.calls.map((call) => call[0])).toEqual([1, 2]);
    });
  });

  test('同じウィンドウで続けて押しても、タブは1回だけ保存する', async (): Promise<void> => {
    openedTabs = [tab(1, 'https://example.com/a')];
    remove.mockImplementationOnce((id: number): Promise<void> => {
      openedTabs = openedTabs.filter((t) => t.id !== id);
      return Promise.resolve();
    });
    await loadBackground();

    await click([CURRENT_WINDOW_ID, CURRENT_WINDOW_ID]);

    expect(await savedBlocks()).toHaveLength(1);
  });

  describe('tabsページのインポートと重なったとき', (): void => {
    const importJson = JSON.stringify({
      v: 2,
      blocks: ['x', 'y'].map((name) => ({
        created_at: 1700000000000,
        tabs: [{ url: `https://example.com/${name}`, title: name }],
      })),
    });
    const savedUrls = async (): Promise<string[]> =>
      (await savedBlocks()).flatMap((block) => block.tabs.map((t) => t.url));
    const importBlocks = async (json = importJson): Promise<unknown> =>
      (await import('./blockService')).blockService.importAllDataJson(json);

    beforeEach((): void => {
      openedTabs = [tab(1, 'https://example.com/a')];
    });

    // 並行すると両方が同じindexを取る。元のタブは閉じるので、
    // 上書きされた側のタブがどこにも残らない
    test.each([
      ['インポート', ['x', 'y', 'a']],
      ['アイコン', ['a', 'x', 'y']],
    ])(
      '%sが先でも、両方のタブを保存する',
      async (first, names): Promise<void> => {
        await loadBackground();
        // 採番の読み込みに時間がかかる状態にする
        const get = jest
          .spyOn(chrome.storage.sync, 'get')
          .mockImplementation((): Promise<{ [key: string]: string }> => {
            const snapshot = { ...syncData };
            return new Promise((resolve) =>
              setTimeout(() => resolve(snapshot), 50),
            );
          });
        const jobs = [importBlocks, click];
        if (first === 'アイコン') {
          jobs.reverse();
        }

        const running = jobs[0]!();
        // 先の保存が採番に入ってから、もう一方を始める
        while (get.mock.calls.length === 0) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        await Promise.all([running, jobs[1]!()]);

        // indexの順に並ぶので、先に始めたほうが前に来る
        expect(await savedUrls()).toEqual(
          names.map((name) => `https://example.com/${name}`),
        );
        expect(remove.mock.calls.map((call) => call[0])).toEqual([1]);
      },
    );

    // 順番を譲らないまま終わると、次の保存が始まらなくなる
    test.each([
      ['読めないJSON', '{'],
      ['書き込みの失敗', importJson],
    ])(
      'インポートが%sで失敗しても、次の保存は進む',
      async (reason, json): Promise<void> => {
        const consoleErrorSpy = jest
          .spyOn(console, 'error')
          .mockImplementation(() => undefined);
        await loadBackground();

        try {
          if (reason === '書き込みの失敗') {
            syncSet
              .mockRejectedValueOnce(new Error('write failed'))
              .mockRejectedValueOnce(new Error('write failed'));
          }
          await importBlocks(json).catch(() => undefined);
          await click();

          expect(await savedUrls()).toEqual(['https://example.com/a']);
        } finally {
          consoleErrorSpy.mockRestore();
        }
      },
    );

    test('アイコンの保存が失敗しても、次のインポートは進む', async (): Promise<void> => {
      const consoleErrorSpy = jest
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
      await loadBackground();

      try {
        syncSet.mockRejectedValueOnce(new Error('write failed'));
        await click();
        await importBlocks();

        expect(await savedUrls()).toEqual([
          'https://example.com/x',
          'https://example.com/y',
        ]);
        expect(remove).not.toHaveBeenCalled();
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });
  });

  // ここから分割保存(#263)
  test('1ブロックに収まらないタブは順番を保って分割し、お知らせを出す', async (): Promise<void> => {
    openedTabs = largeTabs(40);
    await loadBackground();

    await click();

    const blocks = await savedBlocks();
    expect(blocks.length).toBeGreaterThan(1);
    expect(blocks.flatMap((block) => block.tabs.map((t) => t.url))).toEqual(
      openedTabs.map((t) => t.url),
    );
    expect(blocks.map((block) => block.indexNum)).toEqual(
      blocks.map((_, i) => 3 + i),
    );
    expect(syncData['t_len']).toBe(String(3 + blocks.length));
    expect(localData['notice']).toBe(
      `content_msg_block_split ${blocks.length}`,
    );
    expect(localData['error']).toBeUndefined();
    expect(remove).toHaveBeenCalledTimes(40);
  });

  test('お知らせを書けなくても、保存できたタブは閉じる', async (): Promise<void> => {
    const consoleErrorSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    openedTabs = largeTabs(40);
    await loadBackground();
    jest
      .spyOn(chromeService.notice, 'set')
      .mockRejectedValue(new Error('local storage failed'));

    try {
      await click();

      expect(remove).toHaveBeenCalledTimes(40);
      expect(localData['error']).toBeUndefined();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  describe('保存できなかったとき', (): void => {
    let consoleErrorSpy: jest.SpyInstance;

    beforeEach((): void => {
      consoleErrorSpy = jest
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
    });

    afterEach((): void => {
      consoleErrorSpy.mockRestore();
    });

    // 保存できていないタブを閉じると、どこにも残らず失われる
    test('全体の上限を超えるなら、何も書かずタブも閉じない', async (): Promise<void> => {
      // 分割した各ブロックは収まるが、全体では上限を超える状態にする
      for (let i = 10; i < 22; i++) {
        syncData[`td_${i}`] = 'x'.repeat(8000);
      }
      openedTabs = largeTabs(40);
      const before = { ...syncData };
      await loadBackground();

      await click();

      expect(syncData).toEqual(before);
      expect(remove).not.toHaveBeenCalled();
      expect(localData['error']).toContain('kQuotaBytes');
      expect(localData['notice']).toBeUndefined();
    });

    // 実物のsetは一部だけ書いて失敗することはないが、その前提が崩れても
    // タブを失わないことを確かめる
    test('一部のブロックだけ書けて失敗したら、タブを1つも閉じない', async (): Promise<void> => {
      openedTabs = largeTabs(40);
      syncSet.mockImplementationOnce((items: { [key: string]: string }) => {
        syncData['td_3'] = items['td_3']!;
        return Promise.reject(new Error('write failed'));
      });
      await loadBackground();

      await click();

      expect(remove).not.toHaveBeenCalled();
      expect(localData['error']).toBe('write failed');
      expect(localData['notice']).toBeUndefined();

      // もう一度保存しても、書けていたブロックは上書きしない
      const written = syncData['td_3'];
      delete localData['error'];
      await click();

      expect(syncData['td_3']).toBe(written);
      expect(
        (await savedBlocks())
          .filter((block) => block.indexNum > 3)
          .flatMap((block) => block.tabs.map((t) => t.url)),
      ).toEqual(openedTabs.map((t) => t.url));
      expect(remove).toHaveBeenCalledTimes(40);
    });

    test('1つで上限を超えるタブがあれば、何も書かず原因のタブを伝える', async (): Promise<void> => {
      openedTabs = [
        tab(1, 'https://example.com/a'),
        { ...tab(2, `https://example.com/${noise(1, 12000)}`), title: 'huge' },
      ];
      await loadBackground();

      await click();

      expect(syncSet).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(localData['error']).toBe('content_msg_tab_too_large huge');
    });
  });
});
