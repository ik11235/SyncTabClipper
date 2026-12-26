/**
 * @jest-environment jsdom
 */
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { NoticeDisplay } from './notice';
import { chromeService } from '../chromeService';

// テスティングライブラリを介さず素のactを使うため必要
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 表示と確認済みの扱いはErrorDisplayと共通なので、error.test.tsxで確かめている。
// ここではお知らせ用の保存先と見た目につながっていることだけを見る
describe('NoticeDisplay', (): void => {
  let container: HTMLDivElement;
  let root: Root;
  let localData: { [key: string]: string };

  beforeEach((): void => {
    localData = {
      [chromeService.notice.noticeKey]: '分けて保存しました',
      [chromeService.errorLog.errorKey]: 'boom',
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).chrome = {
      storage: {
        local: {
          get: ([key]: string[]) =>
            Promise.resolve({ [key!]: localData[key!] }),
          remove: (key: string): Promise<void> => {
            delete localData[key];
            return Promise.resolve();
          },
        },
        onChanged: { addListener: jest.fn(), removeListener: jest.fn() },
      },
    };
  });

  afterEach((): void => {
    act(() => root.unmount());
    container.remove();
  });

  test('エラーとは別の見た目で表示し、未確認のエラーは消さない', async (): Promise<void> => {
    await act(async () => {
      root = createRoot(container);
      root.render(<NoticeDisplay />);
    });

    expect(container.textContent).toBe('分けて保存しました');
    expect(container.querySelector('.uk-alert-primary')).not.toBeNull();
    expect(container.querySelector('.uk-alert-danger')).toBeNull();
    expect(localData).toEqual({ [chromeService.errorLog.errorKey]: 'boom' });
  });
});
