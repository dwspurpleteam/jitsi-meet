import React from 'react';

const paths = {
    attach: 'M4 4h16v16H4z M13 4v16 M13 12h7',
    chevron: 'M6 9l6 6 6-6',
    close: 'M6 6l12 12M6 18L18 6',
    detach: 'M10 4H4v16h16v-6 M14 4h6v6 M20 4L10 14',
    dock: 'M7 4h13v13H7z M4 8v12h12 M10 13h7',
    minimize: 'M5 17h14',
    puzzle: 'M4 5h5a3 3 0 1 1 6 0h4v5a3 3 0 1 1 0 6v4h-5a3 3 0 1 0-6 0H4v-5a3 3 0 1 0 0-6z',
    restore: 'M9 5H4v15h15v-5 M14 5h5v5 M19 5l-8 8'
};

export default function WindowIcon({ name }: { name: keyof typeof paths; }) {
    return (
        <svg
            aria-hidden = 'true'
            fill = 'none'
            height = '20'
            stroke = 'currentColor'
            strokeLinecap = 'round'
            strokeLinejoin = 'round'
            strokeWidth = '1.8'
            viewBox = '0 0 24 24'
            width = '20'>
            <path d = { paths[name] } />
        </svg>
    );
}
