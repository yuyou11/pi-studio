import type { ReactNode } from 'react';

export const Empty = ({ children }: { children: ReactNode }) => (
  <div className="flex h-full items-center justify-center p-6 text-center text-sm whitespace-pre-line text-muted-foreground">
    {children}
  </div>
);
