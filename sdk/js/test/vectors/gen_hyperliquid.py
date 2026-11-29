"""Writes hyperliquid.json: signatures and hashes from the official Hyperliquid Python SDK, used as test vectors."""

import json
import pathlib
import sys

from eth_account import Account
from eth_account.messages import _hash_eip191_message, encode_typed_data
from eth_utils import to_hex
from hyperliquid.utils.signing import (
    SEND_ASSET_SIGN_TYPES,
    action_hash,
    add_multi_sig_fields,
    add_multi_sig_types,
    sign_convert_to_multi_sig_user_action,
    sign_multi_sig_action,
    sign_multi_sig_user_signed_action_payload,
    order_request_to_order_wire,
    order_wires_to_order_action,
    sign_l1_action,
    sign_spot_transfer_action,
    sign_usd_class_transfer_action,
    sign_usd_transfer_action,
    sign_user_set_abstraction_action,
    user_signed_payload,
)

KEYS = {
    "lp": "0x" + "11" * 32,
    "taker": "0x" + "22" * 32,
    "escrow": "0x" + "33" * 32,
}
TOKENS = {True: "USDC:0x6d1e7cde53ba9467b783cb7c530ce054", False: "USDC:0xeb62eee3685fc4c43992febcd9e75443"}
CASES = [
    {"mainnet": True, "amount": "1000.0", "nonce": 1795774153000},
    {"mainnet": False, "amount": "1.5", "nonce": 1795860553120},
]


def main():
    wallets = {k: Account.from_key(v) for k, v in KEYS.items()}
    addr = {k: w.address.lower() for k, w in wallets.items()}
    out = {"sdk": "hyperliquid-python-sdk 0.24.1", "keys": KEYS, "addresses": addr, "cases": []}
    for case in CASES:
        mainnet, nonce = case["mainnet"], case["nonce"]
        chain = "Mainnet" if mainnet else "Testnet"
        # Claim: escrow -> taker, submitted by the taker as leader.
        inner = {
            "type": "sendAsset",
            "signatureChainId": "0x66eee",
            "hyperliquidChain": chain,
            "destination": addr["taker"],
            "sourceDex": "",
            "destinationDex": "",
            "token": TOKENS[mainnet],
            "amount": case["amount"],
            "fromSubAccount": "",
            "nonce": nonce,
        }
        envelope = add_multi_sig_fields(inner, addr["escrow"], addr["taker"])
        data = user_signed_payload(
            "HyperliquidTransaction:SendAsset", add_multi_sig_types(SEND_ASSET_SIGN_TYPES), envelope
        )
        digest = _hash_eip191_message(encode_typed_data(full_message=data))
        sigs = [
            sign_multi_sig_user_signed_action_payload(
                wallets[who], dict(inner), mainnet, SEND_ASSET_SIGN_TYPES,
                "HyperliquidTransaction:SendAsset", addr["escrow"], addr["taker"],
            )
            for who in ("lp", "taker")
        ]
        multi = {
            "type": "multiSig",
            "signatureChainId": "0x66eee",
            "signatures": sigs,
            "payload": {"multiSigUser": addr["escrow"], "outerSigner": addr["taker"], "action": inner},
        }
        without_type = {k: v for k, v in multi.items() if k != "type"}
        outer = sign_multi_sig_action(wallets["taker"], multi, mainnet, None, nonce, None)
        # Escrow setup: convertToMultiSigUser signed by the escrow key itself.
        signers = sorted([addr["lp"], addr["taker"]])
        convert = {
            "type": "convertToMultiSigUser",
            "signers": json.dumps({"authorizedUsers": signers, "threshold": 2}),
            "nonce": nonce,
        }
        convert_sig = sign_convert_to_multi_sig_user_action(wallets["escrow"], convert, mainnet)
        # Standard mode for the escrow, as exchange.user_set_abstraction builds it.
        mode = {"type": "userSetAbstraction", "user": addr["escrow"], "abstraction": "disabled", "nonce": nonce}
        mode_sig = sign_user_set_abstraction_action(wallets["escrow"], mode, mainnet)
        # LP funds the escrow, as exchange.usd_transfer builds it; and a noop as exchange.noop signs it.
        fund = {"destination": addr["escrow"], "amount": case["amount"], "time": nonce, "type": "usdSend"}
        fund_sig = sign_usd_transfer_action(wallets["lp"], fund, mainnet)
        noop_sig = sign_l1_action(wallets["lp"], {"type": "noop"}, None, nonce + 7, None, mainnet)
        # The escrow moves spot USDC to perp, as exchange.usd_class_transfer builds it.
        move = {"type": "usdClassTransfer", "amount": case["amount"], "toPerp": True, "nonce": nonce + 9}
        move_sig = sign_usd_class_transfer_action(wallets["escrow"], move, mainnet)
        # A spot buy (IOC) as exchange.order builds it, and a spot send of HYPE to HyperEVM.
        order = order_wires_to_order_action([order_request_to_order_wire(
            {"coin": "HYPE/USDC", "is_buy": True, "sz": 0.12, "limit_px": 185.33, "order_type": {"limit": {"tif": "Ioc"}}, "reduce_only": False},
            11035,
        )])
        order_sig = sign_l1_action(wallets["lp"], order, None, nonce + 11, None, mainnet)
        spot = {"destination": "0x2222222222222222222222222222222222222222", "amount": "0.12",
                "token": "HYPE:0x7317beb7cceed72ef0b346074cc8e7ab", "time": nonce + 13, "type": "spotSend"}
        spot_sig = sign_spot_transfer_action(wallets["lp"], spot, mainnet)
        out["cases"].append({
            **case,
            "innerAction": inner,
            "innerDigest": to_hex(digest),
            "innerSignatures": sigs,
            "multiSigAction": multi,
            "multiSigActionHash": to_hex(action_hash(without_type, None, nonce, None)),
            "outerSignature": outer,
            "convertAction": convert,
            "convertSignature": convert_sig,
            "modeAction": mode,
            "modeSignature": mode_sig,
            "fundAction": fund,
            "fundSignature": fund_sig,
            "noopNonce": nonce + 7,
            "noopSignature": noop_sig,
            "moveAction": move,
            "moveSignature": move_sig,
            "orderAction": order,
            "orderNonce": nonce + 11,
            "orderSignature": order_sig,
            "spotAction": spot,
            "spotSignature": spot_sig,
        })
    pathlib.Path(sys.argv[1]).write_text(json.dumps(out, indent=2) + "\n")


if __name__ == "__main__":
    main()
