import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { EvidenceAssuranceBadge } from '@/app/components/governance/EvidenceAssuranceBadge';

describe('EvidenceAssuranceBadge', () => {
  it('renders the server-issued L2 label and uncertainty radius', () => {
    render(<EvidenceAssuranceBadge assuranceLevel="L2" uncertaintyRadiusMeters={124.6} />);

    expect(screen.getByText('L2 — vị trí suy luận · ±125 m')).toBeInTheDocument();
  });

  it('prioritizes a constraint conflict over any previous assurance level', () => {
    render(<EvidenceAssuranceBadge assuranceLevel="L3" assuranceConflict="CONSTRAINT_CONFLICT" uncertaintyRadiusMeters={10} />);

    expect(screen.getByText('Ràng buộc vị trí mâu thuẫn')).toBeInTheDocument();
    expect(screen.queryByText(/L3/)).not.toBeInTheDocument();
  });

  it('stays hidden while the backend is in shadow mode', () => {
    const { container } = render(<EvidenceAssuranceBadge assuranceLevel={null} assuranceConflict={null} />);

    expect(container).toBeEmptyDOMElement();
  });
});
