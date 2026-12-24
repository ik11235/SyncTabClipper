import React, { useEffect, useState } from 'react';

interface StoredAlertProps {
  // メッセージを保存しているstorage.localのキー
  storageKey: string;
  // 参照が変わると購読し直すため、モジュールで定義した関数を渡す
  get: () => Promise<string | null>;
  clear: () => Promise<void>;
  // 種類ごとの見た目を決めるUIkitのクラス
  className: string;
}

// storage.localに保存されたメッセージを、利用者の目に入るまで残して表示する。
// エラー(ErrorDisplay)とお知らせ(NoticeDisplay)で共用する
const StoredAlert: React.FC<StoredAlertProps> = (props) => {
  const { storageKey, get, clear, className } = props;
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    get().then(setMessage).catch(console.error);

    // ページ表示中に発生したもの（tabsページ内の操作やbackground由来）の
    // 即時表示と、他ページでの確認済みクリアへの追随のため
    // storage.localの変更を監視する
    const onChanged = (
      changes: { [key: string]: chrome.storage.StorageChange },
      areaName: string,
    ) => {
      const change = changes[storageKey];
      if (areaName === 'local' && change != null) {
        if (typeof change.newValue === 'string') {
          setMessage(change.newValue);
        } else if (document.visibilityState === 'hidden') {
          // ユーザーが他の可視ページで内容を確認（消費）した。
          // このページは見えていないので表示を取り下げる。
          // 可視ページでは確認済みのアラートをリロードか×まで残す
          setMessage(null);
        }
      }
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, [storageKey, get]);

  // アラートがユーザーの目に入った時点で保存とバッジをクリア（確認済み扱い）。
  // マウント時に消費してしまうと、裏で開いているページが先に消費して
  // 後から開いたページに表示されなくなるため、可視状態になるまで消費しない
  useEffect(() => {
    if (message == null) {
      return;
    }
    const consumeIfVisible = () => {
      if (document.visibilityState === 'visible') {
        clear().catch(console.error);
      }
    };
    consumeIfVisible();
    document.addEventListener('visibilitychange', consumeIfVisible);
    return () =>
      document.removeEventListener('visibilitychange', consumeIfVisible);
  }, [message, clear]);

  if (message == null) {
    return null;
  }

  const close = () => {
    setMessage(null);
    clear().catch(console.error);
  };

  // data-uk-alertを付けるとUIkitがReactを介さずDOMノードを削除してしまい
  // 以降の再レンダリングと不整合を起こすため、閉じる処理はReactのstateで行う
  return (
    <div className={`uk-alert ${className}`}>
      <a className="uk-alert-close" data-uk-close="true" onClick={close}></a>
      <p>{message}</p>
    </div>
  );
};

export default StoredAlert;
