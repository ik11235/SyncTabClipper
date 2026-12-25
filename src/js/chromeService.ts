import { model } from './types/interface';
import { blockService } from './blockService';

export namespace chromeService {
  export namespace storage {
    const tabLengthKey: string = 't_len';
    const tabKey = (index: number): string => `td_${index}`;
    const tabKeyPattern = /^td_(\d+)$/;
    const blockIndexLockName: string = 'block-index';

    /**
     * storage.syncのキーがブロック一覧の内容に関わるものかを返す。
     * storage.onChangedの購読側が、一覧に関係のない変更で
     * 読み直さないための判定に使う
     * @param {string} key 変更されたstorageのキー
     * @return {boolean} ブロックの保存データ or ブロック数のキーならtrue
     */
    export function isBlockDataKey(key: string): boolean {
      return key === tabLengthKey || tabKeyPattern.test(key);
    }

    function deleteSyncStorage(key: string): Promise<void> {
      return chrome.storage.sync.remove(key);
    }

    function setSyncStorage(key: string, value: string): Promise<void> {
      const setObj: { [key: string]: string } = {};
      setObj[key] = value;
      return chrome.storage.sync.set(setObj);
    }

    export async function allClear(): Promise<void> {
      return chrome.storage.sync.clear();
    }

    /**
     * storage.syncに保存されている全アイテムを取得する。
     * 個別にgetすると保存件数だけ往復するうえ、件数を先に知る必要がある
     * @return {Promise<{[key: string]: unknown}>} キーと保存されている値
     */
    async function getAllSyncItems(): Promise<{ [key: string]: unknown }> {
      return chrome.storage.sync.get(null);
    }

    /**
     * ブロックの保存データのキーならそのindexを、そうでなければnullを返す。
     * td_007のような先頭ゼロや、安全な整数を超える桁数のキーは、
     * indexへ数値化するとtabKey()が元のキーに戻せない。これを拾うと
     * 書き戻しが別のキーへ行って同じブロックが2枚に増え、
     * 元のキーはUIから削除できないまま残るため、ブロックとして扱わない
     * @param {string} key storage.syncのキー
     * @return {number | null} ブロックのindex。ブロックでなければnull
     */
    function blockIndexOf(key: string): number | null {
      const matched = tabKeyPattern.exec(key);
      if (matched == null) {
        return null;
      }
      const indexNum = Number(matched[1]);
      if (!Number.isSafeInteger(indexNum) || tabKey(indexNum) !== key) {
        return null;
      }
      return indexNum;
    }

    /**
     * 保存されているブロックのデータを、キーの一覧から集める。
     * 件数はt_lenではなくtd_Nキーの集合そのものを単一のソースとする。
     * t_lenは採番カウンタでしかなく、削除で減らないうえに書き込み失敗で
     * 実データとずれるため、これを走査範囲にすると
     * 「t_lenが壊れると一覧が全滅する」「t_lenの外側のブロックが
     * 一覧に出ないまま次回保存で上書きされる」という取りこぼしが起きる
     * @param {{[key: string]: unknown}} items storage.syncの全アイテム
     * @return {[number, unknown][]} [index, 保存データ]の配列。indexの昇順
     */
    function blockDataOf(items: {
      [key: string]: unknown;
    }): [number, unknown][] {
      const blockData: [number, unknown][] = [];
      for (const [key, value] of Object.entries(items)) {
        const indexNum = blockIndexOf(key);
        if (indexNum == null) {
          continue;
        }
        // 保存しているのは文字列だが、storageが壊れていれば別の型で返る。
        // 型を偽らずinflateEntryに判定させる
        blockData.push([indexNum, value]);
      }
      // キーの列挙順は辞書順(td_10がtd_2より前)なので、そのまま流すと
      // compareBlockEntryが同着と判定するブロックの並びが
      // storageの内部順に左右される
      return blockData.sort((a, b) => a[0] - b[0]);
    }

    /**
     * 採番の下限としてt_lenを読む。
     * t_lenは互換のために書き続けている「使用済みかもしれない範囲」の
     * 手がかりでしかなく、一覧の走査範囲には使わない。
     * これを無視すると、末尾のブロックを削除したあとに同じindexが
     * 再利用され、同期の遅れた端末が持つ古い同じキーの書き戻しと衝突して、
     * 保存したばかりのブロックが古いもので上書きされうる。
     * （storage.syncごと消すallClearではt_lenも消えるため、
     * 全データ削除のあとのindexは0に戻る。そこはこの手がかりの守備範囲外）
     * 壊れていても採番は止めてはいけないので、
     * 数値にできない値は手がかりなし(0)として扱う
     * @param {{[key: string]: unknown}} items storage.syncの全アイテム
     * @return {number} 採番の下限
     */
    function tabLengthHintOf(items: { [key: string]: unknown }): number {
      const tabLength = Number(items[tabLengthKey]);
      if (!Number.isSafeInteger(tabLength) || tabLength <= 0) {
        return 0;
      }
      return tabLength;
    }

    /**
     * まだ使われていないindexを、小さいほうから必要な数だけ返す。
     * indexを単調に進められなくなったときの逃げ道なので、
     * 空いている番号を埋める形で採番する
     * @param {[number, unknown][]} blockData 保存されているブロックのデータ
     * @param {number} count 必要なindexの数
     * @return {number[]} 未使用のindex。昇順
     */
    function smallestUnusedIndexes(
      blockData: [number, unknown][],
      count: number,
    ): number[] {
      const used = new Set(blockData.map(([indexNum]) => indexNum));
      const indexes: number[] = [];
      for (let indexNum = 0; indexes.length < count; indexNum += 1) {
        if (!used.has(indexNum)) {
          indexes.push(indexNum);
        }
      }
      return indexes;
    }

    /**
     * storage.syncの1件に収まる保存データかを返す(#263)。
     * Chromeは、値をJSONにしたバイト数とキーの長さの合計を上限と比べる。
     * 保存する値は文字列なので、中の引用符はエスケープの分だけ増える。
     * Chromeは`<`とU+2028/2029も\uXXXXの6バイトにするため、
     * JSON.stringifyの結果を同じ長さに揃えてから数える
     * @param {string} data 保存データ
     * @param {number} [reserveBytes] あとから書き足すために残しておくバイト数
     * @return {boolean} 収まるならtrue
     */
    export function fitsInItem(data: string, reserveBytes = 0): boolean {
      const json = JSON.stringify(data).replace(/[<\u2028\u2029]/g, '\\u0000');
      // indexは書き込む直前に決まるので、いちばん長いキーで見積もる
      const keyLength = tabKey(Number.MAX_SAFE_INTEGER).length;
      return (
        new TextEncoder().encode(json).length + keyLength + reserveBytes <=
        chrome.storage.sync.QUOTA_BYTES_PER_ITEM
      );
    }

    /**
     * 採番から書き込みまでを、ほかの新しいブロックの保存と重ねずに行う。
     * 重なると両方が同じindexを取り、後の書き込みが先のブロックを上書きする。
     * アイコンからの保存はservice worker、インポートはtabsページで動くので、
     * 両方にまたがって効くWeb Locksを使う。処理が失敗したときも、
     * 途中でページが閉じられたときも、ロックはブラウザが解放する。
     * 処理の中からaddBlocksやこの関数を呼ぶと、自分を待って止まる
     * @param {function(): Promise<T>} job 採番して書き込む処理
     * @return {Promise<T>} 処理の結果
     */
    export async function withBlockIndexLock<T>(
      job: () => Promise<T>,
    ): Promise<T> {
      return navigator.locks.request(blockIndexLockName, job);
    }

    /**
     * 新しいブロックを保存する。
     * 全ブロックとt_lenを1回のsetにまとめる。Chromeはsetの中に上限を
     * 超える分が1件でもあると何も書かないため、一部だけ保存された状態に
     * ならない。失敗したら例外になるので、呼び出し側は解決を待ってから
     * 元のタブを閉じること
     * @param {model.NewBlock[]} blocks 保存するブロック。1件以上
     * @return {Promise<void>}
     */
    export async function addBlocks(blocks: model.NewBlock[]): Promise<void> {
      const data = await Promise.all(blocks.map(blockService.deflateBlock));
      // ほかの保存を待たせないよう、時間のかかる圧縮はロックの前に済ませる
      return withBlockIndexLock(async () => {
        const indexes = await getNextBlockIndexes(blocks.length);
        const items: { [key: string]: string } = {
          [tabLengthKey]: String(Math.max(...indexes) + 1),
        };
        indexes.forEach((indexNum, i) => {
          items[tabKey(indexNum)] = data[i]!;
        });
        return chrome.storage.sync.set(items);
      });
    }

    export async function setBlock(block: model.Block): Promise<void> {
      if (block.tabs.length <= 0) {
        return removeBlock(block.indexNum);
      } else {
        return chromeService.storage.setTabData(
          block.indexNum,
          await blockService.deflateBlock(block),
        );
      }
    }

    /**
     * ブロックの保存データを削除する。
     * 復元できなかったブロック（model.BrokenBlock）も削除できるよう、
     * model.Blockではなくindexだけを受け取る
     * @param {number} indexNum 削除するブロックのindex
     * @return {Promise<void>}
     */
    export async function removeBlock(indexNum: number): Promise<void> {
      const key = tabKey(indexNum);
      return deleteSyncStorage(key);
    }

    export async function setTabData(
      index: number,
      data: string,
    ): Promise<void> {
      const key = tabKey(index);
      return setSyncStorage(key, data);
    }

    /**
     * 次に保存するブロックのindexを書き込む。
     * この拡張自身は一覧の走査にt_lenを使わなくなったが、storage.syncは
     * 複数の端末で共有されるため、まだ更新前のバージョンが動いている端末で
     * 一覧が欠けないよう書き込みは続ける（採番の下限としても読む）
     * @param {number} value 次に保存するブロックのindex
     * @return {Promise<void>}
     */
    export async function setTabLength(value: number): Promise<void> {
      return setSyncStorage(tabLengthKey, value.toString());
    }

    /**
     * 次に保存するブロックに割り当てるindexを返す。
     * 保存済みのindexの最大値+1とすることで、t_lenが実データと
     * ずれていても既存のブロックを上書きしない
     * @return {Promise<number>} 未使用のindex
     */
    export async function getNextBlockIndex(): Promise<number> {
      return (await getNextBlockIndexes(1))[0]!;
    }

    /**
     * 次に保存する複数のブロックに割り当てるindexを返す
     * @param {number} count 必要なindexの数
     * @return {Promise<number[]>} 未使用のindex。昇順
     */
    async function getNextBlockIndexes(count: number): Promise<number[]> {
      const items = await getAllSyncItems();
      const blockData = blockDataOf(items);
      const nextIndex = blockData.reduce(
        (next, [indexNum]) => Math.max(next, indexNum + 1),
        tabLengthHintOf(items),
      );
      // 先に足すと安全な整数を超えて丸められ、判定をすり抜ける
      if (nextIndex <= Number.MAX_SAFE_INTEGER - (count - 1)) {
        return Array.from({ length: count }, (_, i) => nextIndex + i);
      }
      // 安全な整数を超えるindexで保存すると、書いたキーをblockIndexOfが
      // 拾えなくなり、保存したブロックが一覧にも出ず削除もできなくなる。
      // ここまで来たらindexの単調性は諦めて、空いている番号を使う
      return smallestUnusedIndexes(blockData, count);
    }

    export async function getAllBlock(): Promise<model.BlockEntry[]> {
      const blockData = blockDataOf(await getAllSyncItems());
      const entries = await Promise.all(
        // 空文字列は書き込みが壊れた形跡なのでBrokenBlockとして扱う
        blockData.map(([indexNum, json]) => inflateEntry(json, indexNum)),
      );
      return entries.toSorted(blockService.compareBlockEntry);
    }

    /**
     * 保存データ1件を復元する。復元に失敗した場合は例外を伝播させず
     * BrokenBlockを返す（1件の壊れたデータで一覧全体が失われないようにする）
     * @param {unknown} json 保存されていたデータ
     * @param {number} indexNum ブロックのindex
     * @return {Promise<model.BlockEntry>} 復元したBlock or BrokenBlock
     */
    async function inflateEntry(
      json: unknown,
      indexNum: number,
    ): Promise<model.BlockEntry> {
      try {
        if (typeof json !== 'string') {
          throw new Error(
            `Invalid block data: not a string, index=${indexNum}`,
          );
        }
        if (json.length <= 0) {
          throw new Error(`Empty block data: index=${indexNum}`);
        }
        const block = await blockService.inflateJson(json, indexNum);
        if (!Array.isArray(block.tabs)) {
          // タブの配列を持たないブロックは描画もエクスポートもできない。
          // ここで弾かないと、エクスポートにtabsのないブロックが出力され
          // インポートで失敗する不完全なバックアップになる
          throw new Error(`Invalid block data: tabs is not an array`);
        }
        return block;
      } catch (e) {
        console.error(e);
        return {
          indexNum: indexNum,
          broken: true,
          unsupported: e instanceof blockService.UnsupportedVersionError,
          // 読めるはずのデータを壊れたものとして扱わない。
          // キーを常に作らないのは、壊れたブロックの形を変えないため
          ...(e instanceof blockService.LegacyInflateUnavailableError
            ? { unreadable: true }
            : {}),
        };
      }
    }
  }

  export namespace tab {
    export async function createTabs(
      properties: chrome.tabs.CreateProperties,
    ): Promise<void> {
      await chrome.tabs.create(properties);
    }

    async function closeTab(tab: chrome.tabs.Tab): Promise<void> {
      return chrome.tabs.remove(tab.id!);
    }

    export async function closeTabs(tabs: chrome.tabs.Tab[]): Promise<void> {
      await Promise.all(tabs.map((tab) => closeTab(tab)));
    }

    export function queryTabs(
      queryInfo: chrome.tabs.QueryInfo,
    ): Promise<chrome.tabs.Tab[]> {
      return chrome.tabs.query(queryInfo);
    }

    export function tabsPageUrl(): string {
      return chrome.runtime.getURL('tabs.html');
    }

    /**
     * タブがtabsページかを返す。
     * 読み込みが始まったばかりのタブはurlが空でpendingUrlにだけ入るため、
     * 両方を見る（判定を漏らすと、開いたばかりのtabsページを
     * 保存対象に含めたり2枚目を開いたりする）
     * @param {chrome.tabs.Tab} tab 判定するタブ
     * @return {boolean} tabsページならtrue
     */
    export function isTabsPage(tab: chrome.tabs.Tab): boolean {
      const url = tabsPageUrl();
      return tab.url === url || tab.pendingUrl === url;
    }

    /**
     * 開かれているtabsページを探す。
     * chrome.tabs.queryのurl条件はコミット済みのURLにしか当たらず、
     * 開いた直後のtabsページを取りこぼす（連打すると2枚目が開く）ため、
     * 全タブを引いてisTabsPageで絞る
     * @return {Promise<chrome.tabs.Tab[]>} 開かれているtabsページ
     */
    async function openedTabsPages(): Promise<chrome.tabs.Tab[]> {
      const tabs = await queryTabs({});
      return tabs.filter((tab) => tab.id != null && isTabsPage(tab));
    }

    /**
     * tabsページを開く。既に開かれているtabsページがあれば新規に開かず
     * そのタブへ切り替える。
     *
     * 一覧はマウント時のstorageの内容を持つため、同じ端末で複数枚開かれて
     * いると古い一覧からの書き戻しで他のタブでの変更が失われる。開く枚数を
     * 1枚に寄せて頻度を下げる（ユーザーが自力で複数枚開いた状態は起こりうる
     * ため、その場合も残りを閉じたりはせず1枚を選んで切り替える）
     * @param {number} [adoptInto] tabsページを置いておきたいウィンドウのid。
     *   渡すと、別ウィンドウにあるtabsページをこのウィンドウへ引き取る。
     *   このウィンドウのタブをこれから閉じる呼び出し元（アイコンからの保存）が、
     *   最後のタブまで閉じてウィンドウごと消してしまうのを防ぐためのもので、
     *   何も閉じない呼び出し元（コンテキストメニュー）は渡さない
     *   （ユーザーがtabsページ専用に開いているウィンドウを空にしてしまう）
     * @return {Promise<void>}
     */
    export async function createTabsPageTab(adoptInto?: number): Promise<void> {
      const url = tabsPageUrl();
      // 新しく開く場合も引き取り先のウィンドウに置く。省略するとChromeは
      // 最後にアクティブだったウィンドウに開くため、storageへの書き込みを
      // 待つ間にユーザーが別のウィンドウへ移ると、これから全タブを閉じる
      // ウィンドウにtabsページが残らずウィンドウごと消える
      const createProperties: chrome.tabs.CreateProperties = {
        active: true,
        url: url,
        ...(adoptInto == null ? {} : { windowId: adoptInto }),
      };
      const opened = await openedTabsPages();
      // 複数枚開かれている場合は、引き取り先のウィンドウにあるものを優先する。
      // 引き取る必要がなく、ユーザーが見ていた位置もそのまま使える
      const target =
        (adoptInto == null
          ? undefined
          : opened.find((tab) => tab.windowId === adoptInto)) ?? opened[0];
      if (target == null) {
        await chrome.tabs.create(createProperties);
        return;
      }
      const targetId = target.id!;
      // 引き取れないウィンドウ（ポップアップ、別プロファイル）もあるため、
      // 移動の失敗でtabsページを開くのをやめない。移動できなくても
      // そのタブを前に出せば一覧は見られる
      let movedInto: number | null = null;
      if (adoptInto != null && target.windowId !== adoptInto) {
        try {
          await chrome.tabs.move(targetId, { windowId: adoptInto, index: -1 });
          movedInto = adoptInto;
        } catch (error) {
          console.error(error);
        }
      }
      try {
        await chrome.tabs.update(targetId, { active: true });
      } catch (error) {
        // 探した後に閉じられたタブへ書くと失敗する。一覧を開けないまま
        // 終わると、呼び出し元は保存だけ済んで何も起きていないように見える
        console.error(error);
        await chrome.tabs.create(createProperties);
        return;
      }
      const shownIn = movedInto ?? target.windowId;
      if (shownIn != null && shownIn !== adoptInto) {
        // 別ウィンドウのタブはアクティブにしても前面に来ないため、
        // ウィンドウ自体もフォーカスする
        await chrome.windows.update(shownIn, { focused: true });
      }
    }
  }

  export namespace runtime {
    /**
     * 拡張機能自体のバージョン(manifestのversion)を返す
     * @return {string} 拡張機能のバージョン文字列
     */
    export function getExtensionVersion(): string {
      return chrome.runtime.getManifest().version;
    }
  }

  export namespace errorLog {
    export const errorKey = 'error';

    /**
     * エラーをchrome.storage.localに保存し、actionバッジで通知する。
     * service workerではalertが使えないため、tabsページのErrorDisplayが
     * このエラーを表示する。保存とバッジはユーザーがエラーを確認する
     * （可視状態のtabsページに表示される）まで残す
     * @param {unknown} error 発生したエラー（Error以外はStringで文字列化）
     * @return {Promise<void>}
     */
    export async function set(error: unknown): Promise<void> {
      const message = error instanceof Error ? error.message : String(error);
      const setObj: { [key: string]: string } = {};
      setObj[errorKey] = message;
      await chrome.storage.local.set(setObj);
      chrome.action.setBadgeBackgroundColor({ color: '#DD2222' });
      chrome.action.setBadgeText({ text: '!' });
    }

    /**
     * 保存されたエラーメッセージとバッジをクリアする
     * @return {Promise<void>}
     */
    export async function clear(): Promise<void> {
      await chrome.storage.local.remove(errorKey);
      chrome.action.setBadgeText({ text: '' });
    }

    /**
     * 保存されたエラーメッセージを取得する。保存とバッジはクリアしない
     * @return {Promise<string | null>} エラーメッセージ。未保存ならnull
     */
    export async function get(): Promise<string | null> {
      const item = await chrome.storage.local.get([errorKey]);
      return (item[errorKey] as string | undefined) ?? null;
    }
  }

  /**
   * エラーではないお知らせ。service workerからtabsページへ、
   * storage.local経由で伝える。errorLogと違いバッジは付けない
   * （失敗したように見えるため。お知らせを出す保存の後はtabsページが開く）
   */
  export namespace notice {
    export const noticeKey = 'notice';

    /**
     * お知らせを保存する。まだ読まれていないものは置き換える
     * @param {string} message 表示する文面
     * @return {Promise<void>}
     */
    export async function set(message: string): Promise<void> {
      await chrome.storage.local.set({ [noticeKey]: message });
    }

    /**
     * 保存されたお知らせを消す
     * @return {Promise<void>}
     */
    export async function clear(): Promise<void> {
      await chrome.storage.local.remove(noticeKey);
    }

    /**
     * 保存されたお知らせを取得する
     * @return {Promise<string | null>} 文面。未保存ならnull
     */
    export async function get(): Promise<string | null> {
      const item = await chrome.storage.local.get([noticeKey]);
      return (item[noticeKey] as string | undefined) ?? null;
    }
  }

  export namespace ContextMenus {
    const appName = () => chrome.runtime.getManifest().name;
    const parentMenuId = () => `${appName()}.mainMenu`;
    export const gotoTabsPageMenuId = 'gotoTabsPage';

    /**
     * contextMenus.createをPromiseに包む。createはPromiseを返さず、
     * 失敗はcallback内のruntime.lastErrorでしか分からないため、
     * 見に行かないと「Unchecked runtime.lastError」として握りつぶされる
     * @param {chrome.contextMenus.CreateProperties} props 登録するメニュー
     * @return {Promise<void>}
     */
    function create(
      props: chrome.contextMenus.CreateProperties,
    ): Promise<void> {
      return new Promise((resolve, reject) => {
        chrome.contextMenus.create(props, () => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve();
        });
      });
    }

    /**
     * コンテキストメニューを作り直す。
     * メニューはChromeが拡張ごとに永続化しているため、更新や再読み込みで
     * onInstalledが再び発火したときに前回分が残っている。そのまま作ると
     * 「Cannot create item with duplicate id」になるので、いったん全消しする
     * @return {Promise<void>}
     */
    export async function recreateMenus(): Promise<void> {
      await chrome.contextMenus.removeAll();
      await create({
        id: parentMenuId(),
        title: appName(),
        type: 'normal',
        contexts: ['all'],
      });
      await create({
        id: gotoTabsPageMenuId,
        title: chrome.i18n.getMessage('content_msg_open_tab_page'),
        parentId: parentMenuId(),
        type: 'normal',
        contexts: ['all'],
      });
    }
  }
}
