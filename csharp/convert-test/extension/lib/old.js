"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __importDefault = (this && this.__importDefault) || function (mod) { return (mod && mod.__esModule) ? mod : { "default": mod }; };
Object.defineProperty(exports, "__esModule", { value: true });
exports.Kind = void 0;
const path_1 = __importDefault(require("path"));
var Kind;
(function (Kind) { Kind[Kind["A"] = 0] = "A"; Kind[Kind["B"] = 1] = "B"; })(Kind = exports.Kind || (exports.Kind = {}));
var Shape = /** @class */ (function () {
    function Shape(n) { this.n = n; }
    Object.defineProperty(Shape.prototype, "area", { get: function () { return this.n * this.n; }, enumerable: false, configurable: true });
    return Shape;
}());
class Store { constructor() { this.v = 2; } load(x) { return __awaiter(this, void 0, void 0, function* () { const a = yield Promise.resolve(x); try { yield Promise.reject(new Error('bad')); } catch (e) { return [a, this.v, e.message]; } }); } }
module.exports = async function (say) {
    say(Kind, Kind[1], Kind.A, new Shape(3).area, (0, path_1.default.join)('a', 'b').length, yes && !no ? 'y' : 'n');
    say(await new Store().load(7));
    var i, r = [];
    for (i = 0; i < 2; i++) { var v = i * 2; r.push(v); }
    say(i, v, r, !function () { return 0; }());
};
var yes = !0, no = !1;
