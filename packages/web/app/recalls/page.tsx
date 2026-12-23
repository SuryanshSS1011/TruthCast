'use client';

import { useState } from 'react';
import { Alert, Box, Button, Container, TextField, Typography } from '@mui/material';
import Navbar from '@/components/mui/Navbar';
import FactCard from '@/components/recalls/FactCard';
import type { PublicRecord } from '@truthcast/recall/checkpoint';
import { useRecalls, type FeedStatus } from '@/hooks/useRecalls';
import { COLORS } from '@/theme/theme';

const RECORD_NOTE: Partial<Record<PublicRecord['state'], string>> = {
  matches: ' It matches the public record on Solana.',
  overdue: ' It matches the public record on Solana, but that record has not been updated lately.',
  behind: ' Solana shows a newer update than this copy, so a recent notice may be missing. Check again later.',
  none: ' No signed checkpoint was found on Solana, so this copy could not be compared. Someone may be hiding the public record.',
  flooded: ' There are too many posts on the Solana address to read them all, so a conflict could be hidden.',
  unreachable: ' The public record on Solana could not be checked.',
};

function FeedAlert({ feed }: { feed: FeedStatus }) {
  if (feed.state === 'loading') return <Alert severity="info">Checking the recall feed…</Alert>;
  if (feed.state === 'not-set-up') {
    return <Alert severity="warning">The recall feed is not set up yet, so saved facts are not being checked.</Alert>;
  }
  const day = feed.updatedAt ? new Date(feed.updatedAt * 1000).toLocaleDateString() : null;
  if (feed.record === 'conflict') {
    return (
      <Alert severity="error">
        This recall data does not match the public record on Solana, so notices may be hidden from you. “No notice” may be
        wrong until this is fixed.
      </Alert>
    );
  }
  if (feed.state === 'out-of-date') {
    return (
      <Alert severity="error">
        Recall data is out of date{day ? ` (last good update: ${day})` : ''}. “No notice” may be wrong until it updates.
      </Alert>
    );
  }
  return (
    <Alert severity={feed.record === 'matches' || feed.record === 'not-set-up' ? 'success' : 'warning'}>
      Up to date as of {day}, with {feed.notices.toLocaleString()} notices checked on this device.
      {RECORD_NOTE[feed.record]}
      {feed.problem ? ' The latest update could not be used.' : ''}
    </Alert>
  );
}

export default function RecallsPage() {
  const { facts, statuses, feed, storageError, refresh, add, remove, clear, undo } = useRecalls();
  const [text, setText] = useState('');
  const [notSaved, setNotSaved] = useState(false);

  return (
    <Box sx={{ minHeight: '100vh', backgroundColor: COLORS.bg.base }}>
      <Navbar />
      <Container component="main" id="main-content" maxWidth="md" sx={{ pt: 12, pb: 8 }}>
        <Typography component="h1" sx={{ fontFamily: "'Lora', Georgia, serif", fontStyle: 'italic', fontSize: '2.5rem', color: COLORS.text.primary }}>
          Recalls
        </Typography>
        <Typography sx={{ color: COLORS.text.secondary, mb: 3, lineHeight: 1.7 }}>
          Save a fact with the paper it came from. If the paper is retracted, the fact goes on hold here. If its journal raises a concern, you are told. Your facts stay in
          this browser. When a paper has a notice, its DOI is sent to Crossref to read the publisher’s record.
        </Typography>

        <FeedAlert feed={feed} />

        {storageError ? (
          <Alert severity="error" sx={{ mt: 3 }}>Your saved facts could not be read. They were left as they are, and nothing was overwritten.</Alert>
        ) : (
          <Box
            component="form"
            onSubmit={(e: React.FormEvent) => {
              e.preventDefault();
              if (!text.trim()) return;
              const saved = add(text);
              setNotSaved(!saved);
              if (saved) setText('');
            }}
            sx={{ my: 4, display: 'grid', gap: 1.5 }}
          >
            <TextField
              label="Fact and its source"
              placeholder="Finding, then https://doi.org/…"
              multiline
              minRows={3}
              value={text}
              onChange={(e) => setText(e.target.value)}
              inputProps={{ maxLength: 5000 }}
            />
            {notSaved && <Alert severity="error">This fact was not saved. The browser’s storage may be full or blocked.</Alert>}
            <Box sx={{ display: 'flex', gap: 1 }}>
              <Button type="submit" variant="contained" disabled={!text.trim()}>Save fact</Button>
              <Button onClick={() => void refresh()}>Check again</Button>
            </Box>
          </Box>
        )}

        <Box component="ul" sx={{ listStyle: 'none', p: 0, m: 0, display: 'grid', gap: 2 }}>
          {facts.map((fact) => (
            <FactCard
              key={fact.id}
              fact={fact}
              status={statuses[fact.id]}
              onClear={clear}
              onUndo={() => undo(fact)}
              onRemove={() => remove(fact.id)}
            />
          ))}
        </Box>
      </Container>
    </Box>
  );
}
