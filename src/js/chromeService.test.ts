/**
 * @jest-environment jsdom
 *
 * getAllBlockはブラウザ上で動くコードで、復元処理(inflateJson/zlibWrapper)も
 * 実データで通す。node環境との差異で実挙動と乖離しないようjsdomで検証する
 */
import { chromeService } from './chromeService';
import { blockService } from './blockService';
import { model } from './types/interface';

describe('chromeService.errorLog', (): void => {
  let localData: { [key: string]: string };
  const setBadgeText = jest.fn();
  const setBadgeBackgroundColor = jest.fn();

  beforeEach((): void => {
    localData = {};
    setBadgeText.mockClear();
    setBadgeBackgroundColor.mockClear();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).chrome = {
      runtime: {},
      storage: {
        local: {
          set: (obj: { [key: string]: string }): Promise<void> => {
            Object.assign(localData, obj);
            return Promise.resolve();
          },
          get: (keys: string[]): Promise<{ [key: string]: string }> => {
            const res: { [key: string]: string } = {};
            for (const key of keys) {
              const value = localData[key];
              if (value != null) {
                res[key] = value;
              }
            }
            return Promise.resolve(res);
          },
          remove: (key: string): Promise<void> => {
            delete localData[key];
            return Promise.resolve();
          },
        },
      },
      action: {
        setBadgeText: setBadgeText,
        setBadgeBackgroundColor: setBadgeBackgroundColor,
      },
    };
  });

  test('setでエラーが保存されバッジが立つ', async (): Promise<void> => {
    await chromeService.errorLog.set('boom');

    expect(localData[chromeService.errorLog.errorKey]).toBe('boom');
    expect(setBadgeText).toHaveBeenCalledWith({ text: '!' });
    expect(setBadgeBackgroundColor).toHaveBeenCalledWith({ color: '#DD2222' });
  });

  test('setにErrorインスタンスを渡すとmessageが保存される', async (): Promise<void> => {
    await chromeService.errorLog.set(new Error('boom'));

    expect(localData[chromeService.errorLog.errorKey]).toBe('boom');
  });

  test('getで取得しても保存とバッジは残る', async (): Promise<void> => {
    await chromeService.errorLog.set('boom');
    setBadgeText.mockClear();

    await expect(chromeService.errorLog.get()).resolves.toBe('boom');
    expect(localData[chromeService.errorLog.errorKey]).toBe('boom');
    expect(setBadgeText).not.toHaveBeenCalled();
  });

  test('未保存時のgetはnullを返す', async (): Promise<void> => {
    await expect(chromeService.errorLog.get()).resolves.toBeNull();
  });

  test('storage失敗時はErrorインスタンスでrejectしバッジは立たない', async (): Promise<void> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).chrome.storage.local.set = (): Promise<void> => {
      return Promise.reject(new Error('quota exceeded'));
    };

    const result = chromeService.errorLog.set('boom');
    await expect(result).rejects.toBeInstanceOf(Error);
    await expect(result).rejects.toThrow('quota exceeded');
    expect(setBadgeText).not.toHaveBeenCalled();
  });

  test('clearで保存とバッジが消える', async (): Promise<void> => {
    await chromeService.errorLog.set('boom');
    await chromeService.errorLog.clear();

    expect(localData[chromeService.errorLog.errorKey]).toBeUndefined();
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: '' });
  });
});

describe('chromeService.storage.getAllBlock', (): void => {
  // storageが壊れていれば文字列以外も返りうるため、値の型は絞らない
  let syncData: { [key: string]: unknown };
  let consoleErrorSpy: jest.SpyInstance;

  // 正常に復元できる非圧縮v2ブロックのJSON
  const validJson = (createdAt: number, title: string): string =>
    JSON.stringify({
      v: 2,
      ev: '9.9.9',
      created_at: createdAt,
      tabs: [{ url: `https://example.com/${title}`, title: title }],
    });

  beforeEach((): void => {
    syncData = {};
    // 復元失敗の内容はconsole.errorに出るため、テスト出力を汚さないよう抑止する
    consoleErrorSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).chrome = {
      storage: {
        sync: {
          // 実際のchrome.storage.syncと同じく、nullを渡されたら全キーを返す
          get: (keys: string[] | null): Promise<{ [key: string]: unknown }> => {
            if (keys == null) {
              return Promise.resolve({ ...syncData });
            }
            const res: { [key: string]: unknown } = {};
            for (const key of keys) {
              const value = syncData[key];
              if (value != null) {
                res[key] = value;
              }
            }
            return Promise.resolve(res);
          },
        },
      },
    };
  });

  afterEach((): void => {
    consoleErrorSpy.mockRestore();
  });

  test('全ブロックが正常なら作成日の降順で全件返る', async (): Promise<void> => {
    syncData['t_len'] = '2';
    syncData['td_0'] = validJson(1609556645678, 'old');
    syncData['td_1'] = validJson(1640000000000, 'new');

    const res = await chromeService.storage.getAllBlock();

    expect(res).toHaveLength(2);
    expect(res.map((entry) => entry.indexNum)).toEqual([1, 0]);
    expect(res.some((entry) => blockService.isBrokenBlock(entry))).toBe(false);
  });

  // 1件の壊れたデータで一覧全体が失われないことの回帰テスト(#192)
  test.each([
    ['JSONとして壊れている', '{"v":2,"created_at":1', false],
    ['未対応バージョン', '{"v":99,"created_at":1609556645678,"tabs":[]}', true],
    ['空文字列(書き込みが壊れた形跡)', '', false],
    ['tabsがない', '{"v":2,"created_at":1609556645678}', false],
    [
      'tabsが配列でない',
      '{"v":2,"created_at":1609556645678,"tabs":"oops"}',
      false,
    ],
    // v3の圧縮ペイロードが壊れている場合。DecompressionStreamのrejectが
    // BrokenBlockに落ちること（=呼び出し側をすり抜けないこと）を担保する
    ['v3のdがbase64として壊れている', '{"v":3,"d":"!!!not base64!!!"}', false],
    // v1/v2のbase64はatobで戻す(#237)。bufferのポリフィルは不正な文字を
    // 黙って読み飛ばしていたが、atobは例外を投げる。どちらでも
    // BrokenBlockに落ちること（呼び出し側をすり抜けないこと）を担保する
    ['v2のdがbase64として壊れている', '{"v":2,"d":"!!!not base64!!!"}', false],
    ['v1の素の文字列がbase64として壊れている', '!!!not base64!!!', false],
    ['v3のdがdeflateデータでない', '{"v":3,"d":"bm90IGEgZGVmbGF0ZQ=="}', false],
    ['v3のdが途中で切れている', '{"v":3,"d":"q1ZKLkpNLElNiU8s"}', false],
  ])(
    '1件が復元できない(%s)場合もBrokenBlockとして返り他のブロックは残る',
    async (
      _name: string,
      brokenValue: string,
      unsupported: boolean,
    ): Promise<void> => {
      syncData['t_len'] = '2';
      syncData['td_0'] = brokenValue;
      syncData['td_1'] = validJson(1640000000000, 'valid');

      const res = await chromeService.storage.getAllBlock();

      expect(res).toHaveLength(2);
      // BrokenBlockはcreatedAtが分からないため末尾に並ぶ
      expect(res[0]).toStrictEqual({
        indexNum: 1,
        createdAt: new Date(1640000000000),
        tabs: [{ url: 'https://example.com/valid', title: 'valid' }],
      });
      // 新しいバージョンで保存されただけのデータは、壊れたデータと区別する
      // （削除導線を出すと全同期端末から実データが消えるため）
      expect(res[1]).toStrictEqual({
        indexNum: 0,
        broken: true,
        unsupported: unsupported,
      });
    },
  );

  // 解凍器を読み込めなかっただけの場合、保存データは無事なので
  // 壊れたデータと区別する。区別しないと確認なしで削除できるカードになり、
  // 読めたはずのブロックを全同期端末から消せてしまう(#237)
  test('解凍器を読み込めなかったブロックはunreadableとして返る', async (): Promise<void> => {
    const inflateJsonSpy = jest
      .spyOn(blockService, 'inflateJson')
      .mockRejectedValue(
        new blockService.LegacyInflateUnavailableError('no chunk loader'),
      );
    syncData['td_0'] = validJson(1609556645678, 'legacy');

    try {
      const res = await chromeService.storage.getAllBlock();

      expect(res).toStrictEqual([
        { indexNum: 0, broken: true, unsupported: false, unreadable: true },
      ]);
    } finally {
      inflateJsonSpy.mockRestore();
    }
  });

  // 本当に壊れているデータにはunreadableを付けない。
  // 付けると「読めるはず」の警告が出て、実際には直らないものを待たせる
  test('本当に壊れているブロックにunreadableは付かない', async (): Promise<void> => {
    syncData['td_0'] = '{"v":2,"created_at":1';

    const res = await chromeService.storage.getAllBlock();

    expect(res).toStrictEqual([
      { indexNum: 0, broken: true, unsupported: false },
    ]);
  });

  test('復元できないブロックが複数あってもすべてBrokenBlockとして返る', async (): Promise<void> => {
    syncData['t_len'] = '3';
    syncData['td_0'] = '{"v":2,"created_at":1';
    syncData['td_1'] = validJson(1640000000000, 'valid');
    syncData['td_2'] = '';

    const res = await chromeService.storage.getAllBlock();

    expect(res).toHaveLength(3);
    expect(res.filter((entry) => blockService.isBrokenBlock(entry))).toEqual([
      { indexNum: 0, broken: true, unsupported: false },
      { indexNum: 2, broken: true, unsupported: false },
    ]);
  });

  // 作成日が壊れていてもタブ自体は読めるので、ブロックごと捨てずに残す。
  // Invalid Dateのまま返すとblock.tsxのtoISOString()がRangeErrorになり、
  // compareBlockEntryの比較結果もNaNで非一貫になる
  test('created_atがDateの表現範囲外でもタブを保ったまま返る', async (): Promise<void> => {
    syncData['t_len'] = '1';
    syncData['td_0'] =
      '{"v":2,"created_at":1e20,"tabs":[{"url":"https://example.com/keep","title":"keep"}]}';

    const res = await chromeService.storage.getAllBlock();

    expect(res).toStrictEqual([
      {
        indexNum: 0,
        createdAt: new Date(0),
        tabs: [{ url: 'https://example.com/keep', title: 'keep' }],
      },
    ]);
  });

  // 削除済みのブロックはkeyごと消えるため、indexに穴が空く
  test('indexに欠番があっても残りのブロックは返る', async (): Promise<void> => {
    syncData['t_len'] = '2';
    syncData['td_1'] = validJson(1640000000000, 'valid');

    const res = await chromeService.storage.getAllBlock();

    expect(res).toStrictEqual([
      {
        indexNum: 1,
        createdAt: new Date(1640000000000),
        tabs: [{ url: 'https://example.com/valid', title: 'valid' }],
      },
    ]);
  });

  // t_lenは採番カウンタでしかなく、書き込み失敗や旧形式で壊れうる。
  // これを走査範囲にしていたころは、getTabLengthの例外がapp.tsxの.catchへ
  // 落ちて一覧が丸ごと表示されなくなっていた(#229)
  test.each([
    ['数値にできない値', 'broken'],
    ['空文字列', ''],
    ['負の数', '-3'],
    ['実データより小さい', '1'],
    ['実データより大きい', '99'],
  ])(
    't_lenが%sでも保存されているブロックは全件返る',
    async (_name: string, tabLength: string): Promise<void> => {
      syncData['t_len'] = tabLength;
      syncData['td_0'] = validJson(1609556645678, 'old');
      syncData['td_1'] = validJson(1640000000000, 'new');

      const res = await chromeService.storage.getAllBlock();

      expect(res.map((entry) => entry.indexNum)).toEqual([1, 0]);
    },
  );

  test('t_lenが保存されていなくてもブロックは全件返る', async (): Promise<void> => {
    syncData['td_0'] = validJson(1609556645678, 'old');
    syncData['td_1'] = validJson(1640000000000, 'new');

    const res = await chromeService.storage.getAllBlock();

    expect(res.map((entry) => entry.indexNum)).toEqual([1, 0]);
  });

  // indexへ数値化するとtabKey()が元のキーに戻せないキーを一覧に出すと、
  // 書き戻しが別のキーへ行って同じブロックが2枚に増え、
  // 元のキーはUIから削除できないまま残る
  test.each([
    ['先頭ゼロ', 'td_007'],
    ['安全な整数を超える桁数', 'td_111111111111111111111'],
    // 文字列としては往復するが、+1しても増えないためindexとして使えない
    ['安全な整数の直上', 'td_9007199254740992'],
  ])(
    'indexへ往復できないキー(%s)は一覧に含めない',
    async (_name: string, key: string): Promise<void> => {
      syncData[key] = validJson(1609556645678, 'zombie');
      syncData['td_0'] = validJson(1640000000000, 'valid');

      const res = await chromeService.storage.getAllBlock();

      expect(res.map((entry) => entry.indexNum)).toEqual([0]);
    },
  );

  // 弾く側だけを固定すると、正常な大きいindexまで巻き添えにする変更が
  // テストをすり抜ける
  test('安全な整数の範囲内なら大きいindexでも一覧に含める', async (): Promise<void> => {
    syncData['td_9007199254740991'] = validJson(1640000000000, 'valid');

    const res = await chromeService.storage.getAllBlock();

    expect(res.map((entry) => entry.indexNum)).toEqual([9007199254740991]);
  });

  test('td_0とtd_00が両方あってもtd_0だけを返す', async (): Promise<void> => {
    syncData['td_0'] = validJson(1640000000000, 'valid');
    syncData['td_00'] = validJson(1609556645678, 'zombie');

    const res = await chromeService.storage.getAllBlock();

    expect(res).toStrictEqual([
      {
        indexNum: 0,
        createdAt: new Date(1640000000000),
        tabs: [{ url: 'https://example.com/valid', title: 'valid' }],
      },
    ]);
  });

  // 保存データは文字列だが、storageが壊れていれば別の型で返りうる。
  // inflateEntryをすり抜けて一覧全体をrejectさせないことを担保する(#192)
  test.each([
    ['数値', 42],
    ['null', null],
    ['真偽値', true],
    ['オブジェクト', { tabs: [] }],
    ['配列', []],
  ])(
    '保存データが文字列でない(%s)場合もBrokenBlockとして返る',
    async (_name: string, brokenValue: unknown): Promise<void> => {
      syncData['td_0'] = brokenValue;
      syncData['td_1'] = validJson(1640000000000, 'valid');

      const res = await chromeService.storage.getAllBlock();

      expect(res).toHaveLength(2);
      expect(res[1]).toStrictEqual({
        indexNum: 0,
        broken: true,
        unsupported: false,
      });
    },
  );

  test('ブロック以外のキーは一覧に含めない', async (): Promise<void> => {
    syncData['t_len'] = '1';
    syncData['error'] = 'boom';
    syncData['td_x'] = validJson(1609556645678, 'notablock');
    syncData['td_0'] = validJson(1640000000000, 'valid');

    const res = await chromeService.storage.getAllBlock();

    expect(res.map((entry) => entry.indexNum)).toEqual([0]);
  });
});

describe('chromeService.storage.getNextBlockIndex', (): void => {
  let syncData: { [key: string]: string };

  beforeEach((): void => {
    syncData = {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).chrome = {
      storage: {
        sync: {
          get: (keys: string[] | null): Promise<{ [key: string]: string }> => {
            if (keys == null) {
              return Promise.resolve({ ...syncData });
            }
            const res: { [key: string]: string } = {};
            for (const key of keys) {
              const value = syncData[key];
              if (value != null) {
                res[key] = value;
              }
            }
            return Promise.resolve(res);
          },
        },
      },
    };
  });

  test('1件も保存されておらずt_lenもなければ0を返す', async (): Promise<void> => {
    expect(await chromeService.storage.getNextBlockIndex()).toBe(0);
  });

  test('保存済みindexの最大値+1を返す', async (): Promise<void> => {
    syncData['td_0'] = 'dummy';
    syncData['td_1'] = 'dummy';

    expect(await chromeService.storage.getNextBlockIndex()).toBe(2);
  });

  // 全件削除したあとにindexを0から振り直すと、同期の遅れた端末が持つ
  // 古いtd_0の書き戻しとキーが衝突し、保存したばかりのブロックが
  // 古いもので上書きされうる。t_lenを下限として見て単調性を保つ
  test('全件削除されていてもt_lenの分だけindexを進める', async (): Promise<void> => {
    syncData['t_len'] = '5';

    expect(await chromeService.storage.getNextBlockIndex()).toBe(5);
  });

  // t_lenが壊れていても採番は止めない(#229)
  test.each([
    ['数値にできない値', 'broken'],
    ['空文字列', ''],
    ['負の数', '-3'],
    ['小数', '1.5'],
    ['安全な整数を超える値', '1e21'],
  ])(
    't_lenが%sでも保存済みindexから採番する',
    async (_name: string, tabLength: string): Promise<void> => {
      syncData['t_len'] = tabLength;
      syncData['td_0'] = 'dummy';

      expect(await chromeService.storage.getNextBlockIndex()).toBe(1);
    },
  );

  // 数値化するとtabKey()が元のキーに戻せないキーを採番に混ぜると、
  // 桁あふれでindexが増えなくなり同じキーを上書きし続ける
  test('indexへ往復できないキーは採番の手がかりにしない', async (): Promise<void> => {
    syncData['td_111111111111111111111'] = 'dummy';
    syncData['td_007'] = 'dummy';
    syncData['td_2'] = 'dummy';

    expect(await chromeService.storage.getNextBlockIndex()).toBe(3);
  });

  // 安全な整数を超えるindexで保存すると、書いたキーを読み戻せなくなり、
  // 保存したブロックが一覧にも出ず削除もできなくなる。
  // 単調性を諦めてでも、読み書きできるindexを返す
  test('indexをこれ以上進められないときは空いている最小のindexを返す', async (): Promise<void> => {
    syncData['td_9007199254740991'] = 'dummy';

    const res = await chromeService.storage.getNextBlockIndex();

    expect(Number.isSafeInteger(res)).toBe(true);
    expect(res).toBe(0);
  });

  test('空いている最小のindexを探すとき使用中のindexは飛ばす', async (): Promise<void> => {
    syncData['td_9007199254740991'] = 'dummy';
    syncData['td_0'] = 'dummy';
    syncData['td_1'] = 'dummy';

    expect(await chromeService.storage.getNextBlockIndex()).toBe(2);
  });

  // 削除でindexに穴が空いてもt_lenは減らないため、
  // 欠番をまたいで最大値を見ないと既存ブロックを上書きしてしまう
  test('欠番があっても既存のindexを再利用しない', async (): Promise<void> => {
    syncData['td_0'] = 'dummy';
    syncData['td_3'] = 'dummy';

    expect(await chromeService.storage.getNextBlockIndex()).toBe(4);
  });

  // t_lenの外側に取り残されたブロックを上書きしないことの回帰テスト(#232)
  test('t_lenが実データより小さくても上書きしないindexを返す', async (): Promise<void> => {
    syncData['t_len'] = '1';
    syncData['td_0'] = 'dummy';
    syncData['td_1'] = 'dummy';
    syncData['td_2'] = 'dummy';

    expect(await chromeService.storage.getNextBlockIndex()).toBe(3);
  });
});

// 上限の数え方は実物のChromeで測った値に合わせている(#263)。
// 少なく見積もると、分割したつもりのブロックが書き込めない
describe('chromeService.storage.fitsInItem', (): void => {
  // いちばん長いキー(td_9007199254740991)と、値を囲む引用符の分
  const OVERHEAD = 19 + 2;

  beforeEach((): void => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).chrome = {
      storage: { sync: { QUOTA_BYTES_PER_ITEM: 100 } },
    };
  });

  test.each([
    ['英数字', 'a', 1],
    ['引用符', '"', 2],
    ['日本語', 'あ', 3],
    ['小なり記号', '<', 6],
    ['U+2028', '\u2028', 6],
  ])(
    '%sをChromeと同じバイト数で数える',
    (_name: string, char: string, bytes: number): void => {
      const room = 100 - OVERHEAD - bytes;

      expect(chromeService.storage.fitsInItem('a'.repeat(room) + char)).toBe(
        true,
      );
      expect(
        chromeService.storage.fitsInItem('a'.repeat(room + 1) + char),
      ).toBe(false);
    },
  );
});

describe('chromeService.storage.addBlocks', (): void => {
  const blockOf = (url: string): model.NewBlock => ({
    createdAt: new Date(1609556645678),
    tabs: [{ url, title: url }],
  });
  let syncData: { [key: string]: string };
  const set = jest.fn();

  beforeEach((): void => {
    syncData = {};
    set.mockReset();
    set.mockImplementation((items: { [key: string]: string }) => {
      Object.assign(syncData, items);
      return Promise.resolve();
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).chrome = {
      runtime: { getManifest: () => ({ version: '9.9.9' }) },
      storage: { sync: { get: () => Promise.resolve({ ...syncData }), set } },
    };
  });

  // 分けて書くと、途中で失敗したときに一部だけ残る
  test('全ブロックとt_lenを1回のsetで書く', async (): Promise<void> => {
    syncData = { td_4: 'dummy' };

    await chromeService.storage.addBlocks([blockOf('a'), blockOf('b')]);

    expect(set).toHaveBeenCalledTimes(1);
    expect(Object.keys(syncData).toSorted()).toEqual([
      't_len',
      'td_4',
      'td_5',
      'td_6',
    ]);
    expect(syncData['t_len']).toBe('7');
    expect(syncData['td_4']).toBe('dummy');
  });

  // 先頭のindexから連番で振ると、空き番号の隣にある既存のブロックを上書きする
  test('indexを進められないときも既存のブロックを上書きしない', async (): Promise<void> => {
    syncData = { td_9007199254740991: 'dummy', td_1: 'dummy' };

    await chromeService.storage.addBlocks([blockOf('a'), blockOf('b')]);

    expect(syncData['td_1']).toBe('dummy');
    expect(syncData['td_0']).toContain('"url":"a"');
    expect(syncData['td_2']).toContain('"url":"b"');
  });
});

describe('chromeService.tab.createTabsPageTab', (): void => {
  const tabsPageUrl = 'chrome-extension://abc/tabs.html';
  // アイコンを押したウィンドウ。ここのタブはこれから閉じられるため、
  // tabsページはこのウィンドウへ引き取る必要がある
  const CLICKED_WINDOW_ID = 1;
  let openedTabs: chrome.tabs.Tab[];
  const create = jest.fn();
  const update = jest.fn();
  const move = jest.fn();
  const updateWindow = jest.fn();

  beforeEach((): void => {
    openedTabs = [];
    create.mockClear();
    update.mockClear();
    move.mockClear();
    updateWindow.mockClear();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).chrome = {
      runtime: {
        getURL: (path: string): string => `chrome-extension://abc/${path}`,
      },
      tabs: {
        // 実物のqueryのurl条件はコミット済みのURLにしか当たらないため、
        // urlを指定した問い合わせでは読み込み中のタブを返さない
        query: (queryInfo: chrome.tabs.QueryInfo): Promise<chrome.tabs.Tab[]> =>
          Promise.resolve(
            openedTabs.filter(
              (tab) => queryInfo.url == null || tab.url === queryInfo.url,
            ),
          ),
        create: create,
        update: update,
        move: move,
      },
      windows: {
        update: updateWindow,
      },
    };
  });

  /**
   * 開かれているタブを1件作る
   * @param {number} id タブのid
   * @param {number} windowId タブが属するウィンドウのid
   * @param {string} url タブのURL
   * @return {chrome.tabs.Tab} 作ったタブ
   */
  const tab = (id: number, windowId: number, url: string): chrome.tabs.Tab =>
    ({ id: id, windowId: windowId, url: url }) as chrome.tabs.Tab;

  test('tabsページが開かれていなければ新しいタブで開く', async (): Promise<void> => {
    await chromeService.tab.createTabsPageTab(CLICKED_WINDOW_ID);

    expect(create).toHaveBeenCalledWith({
      active: true,
      url: tabsPageUrl,
      windowId: CLICKED_WINDOW_ID,
    });
    expect(update).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
  });

  // 一覧を複数枚開くと古い一覧からの書き戻しで変更が失われるため、
  // 開いているtabsページがあれば増やさずそこへ切り替える
  test('同じウィンドウにtabsページがあれば新しく開かずそのタブへ切り替える', async (): Promise<void> => {
    openedTabs = [tab(10, CLICKED_WINDOW_ID, tabsPageUrl)];

    await chromeService.tab.createTabsPageTab(CLICKED_WINDOW_ID);

    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(10, { active: true });
    // 同じウィンドウなので引き取る必要も、フォーカスを移す必要もない
    expect(move).not.toHaveBeenCalled();
    expect(updateWindow).not.toHaveBeenCalled();
  });

  // 読み込みが始まったばかりのタブはurlが空でpendingUrlにだけ入る。
  // queryのurl条件では見つからないため、取りこぼすとアイコンの連打で
  // tabsページが2枚開く
  test('読み込み中のtabsページも既存として扱い、2枚目を開かない', async (): Promise<void> => {
    openedTabs = [
      {
        id: 10,
        windowId: CLICKED_WINDOW_ID,
        url: '',
        pendingUrl: tabsPageUrl,
      } as chrome.tabs.Tab,
    ];

    await chromeService.tab.createTabsPageTab(CLICKED_WINDOW_ID);

    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(10, { active: true });
  });

  // フォーカスを別ウィンドウへ移すだけで済ませると、アイコンからの保存では
  // 元のウィンドウが最後のタブまで閉じられてウィンドウごと消える
  test('別のウィンドウにあるtabsページは引き取り先のウィンドウへ移す', async (): Promise<void> => {
    openedTabs = [tab(20, 2, tabsPageUrl)];

    await chromeService.tab.createTabsPageTab(CLICKED_WINDOW_ID);

    expect(create).not.toHaveBeenCalled();
    expect(move).toHaveBeenCalledWith(20, {
      windowId: CLICKED_WINDOW_ID,
      index: -1,
    });
    expect(update).toHaveBeenCalledWith(20, { active: true });
    // 引き取った先は既に手元のウィンドウなのでフォーカスは動かさない
    expect(updateWindow).not.toHaveBeenCalled();
  });

  // 引き取り先を渡さない呼び出し元は、どのウィンドウに開くかを指定しない
  test('引き取り先を渡さなければウィンドウを指定せず新しいタブで開く', async (): Promise<void> => {
    await chromeService.tab.createTabsPageTab();

    expect(create).toHaveBeenCalledWith({ active: true, url: tabsPageUrl });
  });

  // 何も閉じない呼び出し元（コンテキストメニュー）は引き取り先を渡さない。
  // 引き取ると、ユーザーがtabsページ専用に開いているウィンドウを空にする
  test('引き取り先を渡さなければ移動せずそのウィンドウを前に出す', async (): Promise<void> => {
    openedTabs = [tab(20, 2, tabsPageUrl)];

    await chromeService.tab.createTabsPageTab();

    expect(create).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(20, { active: true });
    expect(updateWindow).toHaveBeenCalledWith(2, { focused: true });
  });

  // ユーザーが自力で複数枚開いている状況は起こりうる。
  // 勝手に閉じたりせず、引き取り先にあるものへ切り替える
  test('複数枚開かれているときは引き取り先のタブを選び、他は閉じない', async (): Promise<void> => {
    openedTabs = [
      tab(20, 2, tabsPageUrl),
      tab(10, CLICKED_WINDOW_ID, tabsPageUrl),
    ];

    await chromeService.tab.createTabsPageTab(CLICKED_WINDOW_ID);

    expect(create).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(10, { active: true });
  });

  test('複数枚が別ウィンドウにしかなければ1枚だけを引き取る', async (): Promise<void> => {
    openedTabs = [tab(20, 2, tabsPageUrl), tab(30, 3, tabsPageUrl)];

    await chromeService.tab.createTabsPageTab(CLICKED_WINDOW_ID);

    expect(create).not.toHaveBeenCalled();
    expect(move).toHaveBeenCalledTimes(1);
    expect(move).toHaveBeenCalledWith(20, {
      windowId: CLICKED_WINDOW_ID,
      index: -1,
    });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(20, { active: true });
  });

  // ポップアップや別プロファイルのウィンドウへは移動できない。
  // 移動できないからといって2枚目を開くと、一覧が複数枚になる
  test('引き取れないウィンドウでも2枚目を開かず、そのタブを前に出す', async (): Promise<void> => {
    openedTabs = [tab(20, 2, tabsPageUrl)];
    move.mockRejectedValueOnce(new Error('Tabs cannot be edited right now'));
    const consoleErrorSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    try {
      await chromeService.tab.createTabsPageTab(CLICKED_WINDOW_ID);

      expect(create).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith(20, { active: true });
      expect(updateWindow).toHaveBeenCalledWith(2, { focused: true });
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  // 探した後に閉じられたタブへ書くと失敗する。一覧を開けないまま終わると
  // 呼び出し元は保存だけ済んで何も起きていないように見える
  test('切り替え先のタブが消えていたら新しいタブで開く', async (): Promise<void> => {
    openedTabs = [tab(10, CLICKED_WINDOW_ID, tabsPageUrl)];
    update.mockRejectedValueOnce(new Error('No tab with id: 10'));
    const consoleErrorSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    try {
      await chromeService.tab.createTabsPageTab(CLICKED_WINDOW_ID);

      expect(create).toHaveBeenCalledWith({
        active: true,
        url: tabsPageUrl,
        windowId: CLICKED_WINDOW_ID,
      });
      expect(updateWindow).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  test('tabsページ以外のタブは切り替え先にしない', async (): Promise<void> => {
    openedTabs = [tab(10, CLICKED_WINDOW_ID, 'https://example.com/')];

    await chromeService.tab.createTabsPageTab(CLICKED_WINDOW_ID);

    expect(update).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith({
      active: true,
      url: tabsPageUrl,
      windowId: CLICKED_WINDOW_ID,
    });
  });
});

describe('chromeService.tab.isTabsPage', (): void => {
  beforeEach((): void => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).chrome = {
      runtime: {
        getURL: (path: string): string => `chrome-extension://abc/${path}`,
      },
    };
  });

  test.each([
    ['urlがtabsページ', { url: 'chrome-extension://abc/tabs.html' }, true],
    // 読み込みが始まったばかりのタブはurlが空でpendingUrlにだけ入る
    [
      '読み込み中のtabsページ',
      { url: '', pendingUrl: 'chrome-extension://abc/tabs.html' },
      true,
    ],
    ['別のページ', { url: 'https://example.com/' }, false],
    ['urlを持たないタブ', {}, false],
  ])('%sの判定は%s', (_name: string, tab: object, expected: boolean): void => {
    expect(chromeService.tab.isTabsPage(tab as chrome.tabs.Tab)).toBe(expected);
  });
});

describe('chromeService.storage.isBlockDataKey', (): void => {
  test.each([
    ['t_len', true],
    ['td_0', true],
    ['td_12', true],
    ['td_', false],
    ['td_x', false],
    ['td_1x', false],
    ['error', false],
    ['', false],
  ])('%sの判定は%s', (key: string, expected: boolean): void => {
    expect(chromeService.storage.isBlockDataKey(key)).toBe(expected);
  });
});

describe('chromeService.ContextMenus.recreateMenus', (): void => {
  // Chromeが拡張ごとに保持しているメニューを、idをキーに再現する
  let registered: Map<string | number, chrome.contextMenus.CreateProperties>;
  let calls: string[];

  beforeEach((): void => {
    registered = new Map();
    calls = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).chrome = {
      runtime: {
        getManifest: () => ({ name: 'SyncTabClipper', version: '9.9.9' }),
        lastError: undefined,
      },
      i18n: { getMessage: (key: string): string => key },
      contextMenus: {
        removeAll: (): Promise<void> => {
          calls.push('removeAll');
          registered.clear();
          return Promise.resolve();
        },
        create: (
          props: chrome.contextMenus.CreateProperties,
          callback: () => void,
        ): void => {
          calls.push(`create:${String(props.id)}`);
          if (props.id != null && registered.has(props.id)) {
            // 実物はlastErrorをセットしたうえでcallbackを呼ぶ
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const runtime = chrome.runtime as any;
            runtime.lastError = {
              message: `Cannot create item with duplicate id ${String(props.id)}`,
            };
            callback();
            runtime.lastError = undefined;
            return;
          }
          if (props.id != null) {
            registered.set(props.id, props);
          }
          callback();
        },
      },
    };
  });

  test('親メニューとtabsページを開くメニューを登録する', async (): Promise<void> => {
    await chromeService.ContextMenus.recreateMenus();

    expect(calls).toEqual([
      'removeAll',
      'create:SyncTabClipper.mainMenu',
      'create:gotoTabsPage',
    ]);
    expect(registered.get('gotoTabsPage')?.parentId).toBe(
      'SyncTabClipper.mainMenu',
    );
  });

  test('前回分のメニューが残っていても重複エラーにならない', async (): Promise<void> => {
    // 拡張の更新や再読み込みでonInstalledが再発火した状況
    await chromeService.ContextMenus.recreateMenus();
    calls = [];

    await expect(
      chromeService.ContextMenus.recreateMenus(),
    ).resolves.toBeUndefined();
    expect(calls[0]).toBe('removeAll');
    expect(registered.size).toBe(2);
  });

  test('createが失敗したときはlastErrorの内容で失敗する', async (): Promise<void> => {
    // removeAllが効かなかった場合でも、エラーがUnchecked runtime.lastErrorとして
    // 握りつぶされずに呼び出し側へ届く
    chrome.contextMenus.removeAll = (): Promise<void> => Promise.resolve();
    registered.set('SyncTabClipper.mainMenu', { title: 'SyncTabClipper' });

    await expect(chromeService.ContextMenus.recreateMenus()).rejects.toThrow(
      'Cannot create item with duplicate id SyncTabClipper.mainMenu',
    );
  });
});
