import React from 'react';
import { chromeService } from '../chromeService';
import StoredAlert from './storedAlert';

export const NoticeDisplay: React.FC = () => (
  <StoredAlert
    storageKey={chromeService.notice.noticeKey}
    get={chromeService.notice.get}
    clear={chromeService.notice.clear}
    className="uk-alert-primary"
  />
);
