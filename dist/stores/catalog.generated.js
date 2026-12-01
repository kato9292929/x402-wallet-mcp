export const STORES = [
    {
        "id": "bitrefill",
        "name": "Bitrefill",
        "country": "SE",
        "categories": [
            "gift cards",
            "phone top-up",
            "eSIM"
        ],
        "ships_to": [],
        "url": "https://www.bitrefill.com/",
        "keywords": [
            "gift card",
            "ギフトカード",
            "top-up",
            "チャージ",
            "eSIM",
            "Amazon"
        ],
        "payment_methods": [
            {
                "asset": "USDC",
                "network": "base",
                "mechanism": "Bitrefill checkout (address shown at checkout)",
                "steps": [
                    "Add a gift card, phone top-up or eSIM to the cart and go to checkout (digital goods: no address needed).",
                    "Choose USD Coin (USDC) and the Base network.",
                    "Send exactly the amount shown to the address shown, from your own wallet.",
                    "Always send the exact token on the exact network you picked at checkout."
                ]
            },
            {
                "asset": "USDC",
                "network": "polygon",
                "mechanism": "Bitrefill checkout (address shown at checkout)",
                "steps": [
                    "Add a gift card, phone top-up or eSIM to the cart and go to checkout (digital goods: no address needed).",
                    "Choose USD Coin (USDC) and the Polygon network.",
                    "Send exactly the amount shown to the address shown, from your own wallet. On Polygon this is native USDC, not bridged USDC.e.",
                    "Always send the exact token on the exact network you picked at checkout."
                ]
            },
            {
                "asset": "BTC",
                "network": "lightning",
                "mechanism": "Bitrefill checkout (Lightning invoice)",
                "steps": [
                    "Add a gift card, phone top-up or eSIM to the cart and go to checkout (digital goods: no address needed).",
                    "Choose Bitcoin and Lightning.",
                    "Pay the Lightning invoice shown from your own Lightning wallet."
                ]
            }
        ],
        "checks": []
    },
    {
        "id": "nihonchokuhan",
        "name": "日本直販 (NIHONCHOKUHAN)",
        "country": "JP",
        "categories": [
            "general goods",
            "food"
        ],
        "ships_to": [
            "JP"
        ],
        "url": "https://www.666-666.jp/",
        "keywords": [
            "日本直販",
            "通販",
            "食品"
        ],
        "payment_methods": [
            {
                "asset": "JPYC",
                "network": "polygon",
                "mechanism": "Token payment (trial): payment link by email, approved in MetaMask, no gas fee",
                "steps": [
                    "Log in to the 日本直販 store and choose the product.",
                    "At checkout, choose トークン決済 (token payment) and place the order.",
                    "Open the payment link in the email 「【NIHONCHOKUHAN】トークン決済手続きのご連絡」.",
                    "Approve the JPYC payment (JPYC on Polygon) in MetaMask. No gas fee is charged."
                ]
            }
        ],
        "checks": []
    }
];
