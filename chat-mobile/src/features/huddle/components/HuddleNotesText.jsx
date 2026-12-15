import React from 'react';
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ExternalLink } from 'lucide-react-native';
import { extractNoteLinks, normalizeSafeNoteUrl, tokenizeNoteLinks } from '../utils/huddleNotesLinks';

function openSafeNoteUrl(href) {
  const safeHref = normalizeSafeNoteUrl(href);
  if (!safeHref) return;
  Linking.openURL(safeHref).catch(() => {});
}

export function HuddleNotesText({ text, emptyText = '', textStyle, linkStyle }) {
  if (!text) {
    return emptyText ? <Text style={textStyle}>{emptyText}</Text> : null;
  }

  const tokens = tokenizeNoteLinks(text);
  if (!tokens.length) {
    return <Text style={textStyle}>{text}</Text>;
  }

  return (
    <Text style={textStyle}>
      {tokens.map((token, index) => {
        if (token.type === 'link') {
          return (
            <Text
              key={`${index}-${token.href}`}
              accessibilityRole="link"
              onPress={() => openSafeNoteUrl(token.href)}
              style={[styles.linkText, linkStyle]}
            >
              {token.text}
            </Text>
          );
        }
        return <React.Fragment key={index}>{token.value}</React.Fragment>;
      })}
    </Text>
  );
}

export function HuddleNotesLinksBar({ text }) {
  const links = extractNoteLinks(text);
  if (!links.length) return null;

  return (
    <View style={styles.linksContainer} accessibilityLabel="Detected links in notes">
      <Text style={styles.linksLabel}>Links</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.linksRow}>
        {links.map((link) => (
          <Pressable
            key={link.href}
            accessibilityRole="link"
            accessibilityLabel={`Open ${link.text}`}
            onPress={() => openSafeNoteUrl(link.href)}
            style={styles.linkChip}
          >
            <ExternalLink size={12} color="#A5B4FC" />
            <Text numberOfLines={1} style={styles.linkChipText}>
              {link.text}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  linkText: {
    color: '#6366F1',
    textDecorationLine: 'underline',
  },
  linksContainer: {
    marginTop: 8,
    marginBottom: 4,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#334155',
    backgroundColor: '#0F172A',
  },
  linksLabel: {
    color: '#94A3B8',
    fontSize: 10,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 6,
  },
  linksRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  linkChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    maxWidth: 240,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(129, 140, 248, 0.35)',
    backgroundColor: 'rgba(129, 140, 248, 0.14)',
  },
  linkChipText: {
    color: '#A5B4FC',
    fontSize: 12,
    fontWeight: '500',
  },
});
