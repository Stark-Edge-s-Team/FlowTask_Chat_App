import { Fragment } from 'react';
import { ExternalLink } from 'lucide-react';
import { extractNoteLinks, tokenizeNoteLinks } from '../../../../shared/huddleNotesLinks.js';

export function HuddleNotesText({ text, emptyText = '' }) {
  if (!text) return emptyText;
  const tokens = tokenizeNoteLinks(text);
  if (!tokens.length) return text;

  return tokens.map((token, index) => {
    if (token.type === 'link') {
      return (
        <a
          key={`${index}-${token.href}`}
          href={token.href}
          target="_blank"
          rel="noopener noreferrer"
          className="huddle-notes-link"
          onClick={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {token.text}
        </a>
      );
    }
    return <Fragment key={index}>{token.value}</Fragment>;
  });
}

export function HuddleNotesLinksBar({ text }) {
  const links = extractNoteLinks(text);
  if (!links.length) return null;

  return (
    <div className="huddle-notes-links" aria-label="Detected links in notes">
      <span className="huddle-notes-links-label">Links</span>
      <div className="huddle-notes-links-list">
        {links.map((link) => (
          <a
            key={link.href}
            href={link.href}
            target="_blank"
            rel="noopener noreferrer"
            className="huddle-notes-link-chip"
            title={link.href}
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <ExternalLink size={12} aria-hidden="true" />
            <span>{link.text}</span>
          </a>
        ))}
      </div>
    </div>
  );
}
