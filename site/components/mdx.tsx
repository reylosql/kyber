import { AgentPrompt as BaseAgentPrompt, docsMdxComponents } from 'docs-kit/components';
import type { MDXComponents } from 'mdx/types';
import type { ReactNode } from 'react';
import { DocsCta, HeroActions } from './hero';
import { HeroDemo } from './hero-demo';

function AgentPrompt({ children, title = 'Set up Kyber with a coding agent' }: { children: ReactNode; title?: string }) {
  return <BaseAgentPrompt title={title}>{children}</BaseAgentPrompt>;
}

export function getMDXComponents(components?: MDXComponents): MDXComponents {
  return docsMdxComponents({
    AgentPrompt,
    DocsCta,
    HeroActions,
    HeroDemo,
    ...components,
  });
}
