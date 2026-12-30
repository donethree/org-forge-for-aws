import * as React from 'react';

import Config from '../../config';

/**
 * Defines the App layout and contains logic for routing.
 */
const AppLayout: React.FC<React.PropsWithChildren> = ({ children }) => {
  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-header-inner">
          <div className="brand">
            <a href="/">
              <img
                src={Config.logo}
                alt={`${Config.applicationName} logo`}
                className="brand-logo"
              />
              <span className="brand-name">{Config.applicationName}</span>
            </a>
          </div>
        </div>
      </header>
      <main className="app-main">
        <section className="card">{children}</section>
      </main>
    </div>
  );
};

export default AppLayout;
