import { blockService } from './blockService';
import { chromeService } from './chromeService';

/**
 * service workerではalertが使えないため、エラーをログ出力し、
 * storage.local + actionバッジ経由でtabsページのErrorDisplayに通知する
 * @param {unknown} error 発生したエラー
 */
function handleError(error: unknown): void {
  console.error(error);
  chromeService.errorLog.set(error).catch(console.error);
}

/**
 * アイコンを押したウィンドウの全タブを保存してtabsページを開き、
 * 元のタブを閉じる。tabsページ自身は保存もタブの終了も対象にしない
 * @param {number} windowId アイコンを押したウィンドウのid
 * @return {Promise<void>}
 */
async function saveWindowTabs(windowId: number): Promise<void> {
  // tabsページ自身は保存も終了もしない。保存対象に含めると一覧の中に
  // 一覧ページへのリンクが並んでしまい、終了対象に含めると
  // 切り替えた直後のtabsページを閉じてしまう。
  // 「現在のウィンドウ」で引き直さずidで指すのは、storageへの書き込みを
  // 待っている間にユーザーが別のウィンドウへ移ると、閉じるウィンドウと
  // tabsページを置くウィンドウが食い違うため
  const currentTabs = (
    await chromeService.tab.queryTabs({
      windowId: windowId,
    })
  ).filter((tab) => !chromeService.tab.isTabsPage(tab));
  // tabsページしか開いていないウィンドウでは保存するものがない。
  // 空のブロックを書くとindexだけ進んで無駄な欠番が増えるため、
  // tabsページへの切り替えだけを行う
  if (currentTabs.length > 0) {
    const blocks = await blockService.createBlocks(currentTabs, new Date());
    // 書き込めなければここで例外になり、下のタブを閉じる処理まで進まない
    await chromeService.storage.addBlocks(blocks);
    if (blocks.length > 1) {
      // 勝手に分かれたように見えないよう、これから開くtabsページで伝える。
      // 保存は済んでいるので、伝えられなくても続ける
      await chromeService.notice
        .set(
          chrome.i18n.getMessage('content_msg_block_split', [
            String(blocks.length),
          ]),
        )
        .catch(console.error);
    }
  }
  // このウィンドウのタブはこれから閉じる。別ウィンドウのtabsページを
  // フォーカスするだけで済ませると、最後のタブまで閉じてウィンドウごと消える
  await chromeService.tab.createTabsPageTab(windowId);
  // 閉じ終わるのは待たない。閉じる前に確認を出すページがあると、
  // 答えるまで順番待ち(enqueueSave)の後ろの保存が始まらなくなる
  chromeService.tab.closeTabs(currentTabs).catch(handleError);
}

// 最後に始めた保存。次の保存はこれが済んでから始める
let lastSave: Promise<void> = Promise.resolve();

/**
 * ウィンドウの保存を順番待ちに入れる。
 * 同じウィンドウで続けて押されたとき、前の保存がタブを閉じる前に次を始めると、
 * 同じタブが2つのブロックに保存される。
 * indexの重なりはwithBlockIndexLockが防ぐので、ここの役目ではない
 * @param {number} windowId アイコンを押したウィンドウのid
 */
function enqueueSave(windowId: number): void {
  // 失敗はここで受ける。次の保存まで止めない
  lastSave = lastSave.then(() => saveWindowTabs(windowId)).catch(handleError);
}

chrome.runtime.onInstalled.addListener(() => {
  chromeService.ContextMenus.recreateMenus().catch(handleError);
});

chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId === chromeService.ContextMenus.gotoTabsPageMenuId) {
    // 何も閉じないので、tabsページは開かれている場所のまま見せる。
    // 引き取ると、tabsページ専用に開いているウィンドウを空にしてしまう
    chromeService.tab.createTabsPageTab().catch(handleError);
  }
});

chrome.action.onClicked.addListener((tab) => {
  if (tab.windowId == null) {
    return;
  }
  enqueueSave(tab.windowId);
});
