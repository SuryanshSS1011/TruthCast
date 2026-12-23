'use client';

import { useState } from 'react';
import { Box, Button, Chip, Paper, TextField, Typography } from '@mui/material';
import type { Assessment } from '@truthcast/recall/device';
import type { Fact, FactStatus } from '@truthcast/recall/facts';
import { COLORS } from '@/theme/theme';

const LOOK: Record<FactStatus['state'], { label: string; tone: keyof typeof COLORS.verdict }> = {
  confirmed: { label: 'Retracted', tone: 'FALSE' },
  'on-hold': { label: 'On hold', tone: 'MISLEADING' },
  questioned: { label: 'Concern raised', tone: 'CONFLICTING' },
  'cleared-by-person': { label: 'Kept by you', tone: 'CONFLICTING' },
  clear: { label: 'No notice', tone: 'TRUE' },
  'not-watched': { label: 'Not watched', tone: 'UNVERIFIABLE' },
  unknown: { label: 'Not checked', tone: 'UNVERIFIABLE' },
};

const REASON: Record<Extract<Assessment, { reason: string }>['reason'], string> = {
  'both sources': 'The publisher and Retraction Watch both list this paper as retracted.',
  'one source': 'One source lists this paper as retracted. The other does not, so this is not confirmed.',
  'sources disagree': 'The sources disagree. The retraction may have been reversed, or one record may be out of date.',
  'journal concern': 'The journal has raised a concern about this paper. It is not retracted, but check it before you rely on it.',
  'publisher record not checked yet': 'There is a notice about this paper, but the publisher’s record has not been checked yet.',
};

type Props = {
  fact: Fact;
  status?: FactStatus;
  onClear: (status: FactStatus, note: string) => void;
  onUndo: () => void;
  onRemove: () => void;
};

export default function FactCard({ fact, status, onClear, onUndo, onRemove }: Props) {
  const [reviewing, setReviewing] = useState(false);
  const [note, setNote] = useState('');
  const state = status?.state ?? 'unknown';
  const { label, tone } = LOOK[state];
  const colors = COLORS.verdict[tone];
  const flagged = status?.papers.filter((p) => p.assessment.status !== 'clear') ?? [];
  const held = state === 'on-hold' || state === 'confirmed' || state === 'questioned';
  const flag = flagged.some((p) => p.assessment.status !== 'questioned') ? 'hold' : 'caution';

  return (
    <Paper component="li" sx={{ p: 3, border: `1px solid ${held ? colors.border : COLORS.bg.border}`, backgroundImage: 'none' }}>
      <Chip label={label} size="small" sx={{ color: colors.fg, backgroundColor: colors.bg, border: `1px solid ${colors.border}`, mb: 1.5 }} />
      <Typography sx={{ color: COLORS.text.primary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{fact.text}</Typography>

      {fact.dois.length > 0 && (
        <Typography sx={{ color: COLORS.text.secondary, fontSize: '0.8125rem', mt: 1, overflowWrap: 'anywhere' }}>
          Watching {fact.dois.join(', ')}
        </Typography>
      )}
      {state === 'not-watched' && (
        <Typography sx={{ color: COLORS.text.secondary, fontSize: '0.8125rem', mt: 1 }}>
          Add the paper’s DOI or doi.org link to this fact so it can be watched.
        </Typography>
      )}
      {flagged.map((p) => (
        <Typography key={p.doi} sx={{ color: COLORS.text.secondary, fontSize: '0.8125rem', mt: 1, overflowWrap: 'anywhere' }}>
          {p.assessment.status !== 'clear' && REASON[p.assessment.reason]}{' '}
          <a href={`https://doi.org/${encodeURI(p.doi)}`} target="_blank" rel="noopener noreferrer" style={{ color: COLORS.green.primary }}>
            Open the paper
          </a>
        </Typography>
      ))}

      {reviewing && held && status ? (
        <Box
          component="form"
          onSubmit={(e: React.FormEvent) => {
            e.preventDefault();
            onClear(status, note);
            setReviewing(false);
            setNote('');
          }}
          sx={{ mt: 2, display: 'grid', gap: 1.5 }}
        >
          <Typography sx={{ color: COLORS.text.secondary, fontSize: '0.8125rem' }}>
            {state === 'confirmed' ? 'Two sources say this paper was retracted. Keep the fact only if you have checked it another way. ' : ''}
            The {flag} comes back if a source says something new.
          </Typography>
          <TextField label="Why are you keeping it? (optional)" size="small" value={note} onChange={(e) => setNote(e.target.value)} inputProps={{ maxLength: 500 }} />
          <Box sx={{ display: 'flex', gap: 1 }}>
            <Button type="submit" variant="contained" size="small">Clear the {flag}</Button>
            <Button size="small" onClick={() => setReviewing(false)}>Cancel</Button>
          </Box>
        </Box>
      ) : (
        <Box sx={{ mt: 2, display: 'flex', gap: 1 }}>
          {held && <Button size="small" variant="outlined" onClick={() => setReviewing(true)}>I checked, keep it</Button>}
          {state === 'cleared-by-person' && <Button size="small" variant="outlined" onClick={onUndo}>Put the {flag} back</Button>}
          <Button size="small" color="inherit" onClick={onRemove}>Remove</Button>
        </Box>
      )}
    </Paper>
  );
}
