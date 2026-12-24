import React from 'react';
import { chromeService } from '../chromeService';
import StoredAlert from './storedAlert';

export const ErrorDisplay: React.FC = () => (
  <StoredAlert
    storageKey={chromeService.errorLog.errorKey}
    get={chromeService.errorLog.get}
    clear={chromeService.errorLog.clear}
    className="uk-alert-danger"
  />
);
