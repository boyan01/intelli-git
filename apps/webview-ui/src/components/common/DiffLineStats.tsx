import React from 'react';
import { useTranslation } from 'react-i18next';
import styles from './DiffLineStats.module.css';

export interface DiffLineStatsProps {
    additions: number;
    deletions: number;
    className?: string;
}

export const DiffLineStats: React.FC<DiffLineStatsProps> = ({ additions, deletions, className }) => {
    const { t } = useTranslation();

    if (additions <= 0 && deletions <= 0) {
        return null;
    }

    const label = t('{{additions}} additions, {{deletions}} deletions', { additions, deletions });

    return (
        <span className={`${styles.lineStats}${className ? ` ${className}` : ''}`} title={label} aria-label={label}>
            {additions > 0 && <span className={styles.additions}>+{additions}</span>}
            {deletions > 0 && <span className={styles.deletions}>-{deletions}</span>}
        </span>
    );
};
